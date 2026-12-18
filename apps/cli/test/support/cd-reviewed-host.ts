import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { CampId, CredentialResolver, SetRecord } from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { parseReleaseActionRequest } from "@hobo/cd-core/service";
import { z } from "zod";
import { checkCdController } from "../../src/_generated/cue/controller/parse.js";
import { readProductionFile } from "../../src/cd-production-authority.js";
import { openProductionController } from "../../src/cd-production-controller.js";
import {
	productionAccess,
	serveProductionCd,
} from "../../src/cd-production-host.js";
import { openProductionInputs } from "../../src/cd-production-inputs.js";
import { yardDestination } from "../../src/cd-production-yard.js";
import { orderedReleaseInputs } from "../../src/cd-release-graph.js";
import { createCdOwnerSessions } from "../../src/cd-release-session.js";
import { stageReleaseApplication } from "../../src/cd-release-sources.js";
import { CD_SVID_SIGNING_KEY, openCdRuntime } from "../../src/cd-runtime.js";
import { parseJsonObject } from "../../src/json.js";
import { activateYardGate, type GateRequest } from "./cd-reviewed-gate.js";
import { reviewedYardClient, type YardReview } from "./cd-reviewed-yard.js";

const path = z.string().refine(isAbsolute);
const pin = z.strictObject({
	source: z.string().min(1),
	memberKey: z.string().min(1),
	releaseId: z.string().regex(/^sha256:[0-9a-f]{64}$/u),
});
type Scope = Readonly<{
	campId: CampId;
	yard: string;
	releaseId: string;
	memberKey: string;
	freightId: string;
	revision: string;
	predecessorId: string;
	source?: { campId: string; setId: string };
	restoreSetId?: string;
}>;
export const reviewedHost = z.strictObject({
	home: path,
	port: z.int().min(1024).max(65535),
	clients: z.strictObject({
		proposer: path,
		approver: path,
		executor: path,
		responder: path,
		administrator: path,
	}),
	inputs: z.tuple([pin, pin]),
	enroll: z.custom<(scope: Scope) => Promise<void>>(
		(v) => v instanceof Function,
	),
	authorize: z.custom<
		(request: Scope & YardReview & GateRequest) => Promise<string | undefined>
	>((v) => v instanceof Function),
	confirm: z.custom<(plan: Scope & YardReview) => Promise<boolean>>(
		(v) => v instanceof Function,
	),
});
type ReviewedHost = z.infer<typeof reviewedHost>;
type Trial = Readonly<{
	tenant: string;
	station: string;
	bindle: string;
	junction: string;
	topology: string;
	grants: string;
}>;
function unavailable(): never {
	throw new Error("Mixed Yard host is not enrolled for this operation.");
}
export async function reviewedTrial(
	trial: Trial,
	settings: ReviewedHost,
	cwd: string,
	credentials: CredentialResolver,
) {
	const { tenant, station, bindle, junction } = trial;
	const { home, port, clients } = settings;
	const directories = await Promise.all(
		Object.values(clients).map((d) => realpath(d)),
	);
	const journal = join(home, "cd", "journal.sqlite");
	const exists = await lstat(journal).catch((reason) => {
		if (reason instanceof Error && "code" in reason && reason.code === "ENOENT")
			return;
		throw reason;
	});
	if (
		exists ||
		new Set([await realpath(cwd), ...directories]).size !==
			directories.length + 1 ||
		trial.topology !== join(home, "release-yard.mjs") ||
		trial.grants !== join(home, "release-yard-grants.json")
	)
		return unavailable();
	const env = {
		HOBO_TENANT: tenant,
		HOBO_STATION: station,
		HOBO_CD_SQLITE_PATH: journal,
	};
	const origin = `https://127.0.0.1:${port}`;
	const client = reviewedYardClient(bindle, (role) => ({
		cwd: clients[role],
		env: {},
		async fetch(input, init) {
			const request = new Request(input, init);
			if (
				new URL(request.url).origin !== origin ||
				request.redirect !== "manual"
			)
				return unavailable();
			return fetch(request);
		},
	}));
	let server: Awaited<ReturnType<typeof serveProductionCd>> | undefined;
	async function stop() {
		await server?.close();
		server = undefined;
	}
	async function start() {
		if (server) return unavailable();
		server = await serveProductionCd({
			cwd,
			env,
			hoboHome: home,
			simulate: false,
			host: "127.0.0.1",
			port,
			log() {},
		});
		if (server.url !== origin) return unavailable();
	}
	const hash = async (file: string) =>
		sha256Digest(await readProductionFile(file, 8 * 1024 * 1024));
	const topologyDigest = await hash(trial.topology);
	const grantsDigest = await hash(trial.grants);
	const inputs =
		(await openProductionInputs(home, credentials)) ?? unavailable();
	if (inputs.tenant !== tenant) return unavailable();
	const versions = new Map<string, number>();
	async function checkScope(scope: Scope) {
		const value = await credentials.resolve(
			"owner://HOBO_CD_RELEASE_CONTROLLER",
			"cd-controller",
		);
		const config = checkCdController(parseJsonObject(value.token ?? ""));
		if (!config.ok || config.value.tenant !== tenant) return unavailable();
		const entries = orderedReleaseInputs(config.value);
		const item = entries?.[0];
		if (!item || entries?.length !== 1) return unavailable();
		const { target } = item;
		const { yard } = yardDestination(item);
		if (
			target.provider !== "yard" ||
			target.account !== station ||
			target.project !== junction ||
			target.resourceId !== scope.yard ||
			target.app !== bindle ||
			target.campId !== scope.campId ||
			item.releaseId !== scope.releaseId ||
			item.revision !== scope.revision ||
			item.memberKey !== scope.memberKey ||
			item.predecessorId !== scope.predecessorId ||
			yard.kind !== "oci" ||
			yard.topologyDigest !== topologyDigest ||
			yard.grantsDigest !== grantsDigest ||
			yard.source?.campId !== scope.source?.campId ||
			yard.source?.setId !== scope.source?.setId ||
			yard.restoreSetId !== scope.restoreSetId
		)
			return unavailable();
		return value;
	}
	async function review(scope: Scope) {
		const pinned: CredentialResolver = {
			resolve: (ref, purpose) =>
				ref === "owner://HOBO_CD_RELEASE_CONTROLLER" &&
				purpose === "cd-controller"
					? checkScope(scope)
					: credentials.resolve(ref, purpose),
		};
		const read = async (entry: string) =>
			(await credentials.resolve(`owner://${entry}`, "cd-operator")).token ??
			unavailable();
		const access = await productionAccess(read, tenant);
		if (access.origin !== origin) return unavailable();
		const controller = await openProductionController(home, tenant, pinned);
		if (!controller?.runtime.yardEnrollment) return unavailable();
		const runtime = await openCdRuntime({
			...inputs.runtime,
			...controller.runtime,
			cwd,
			env,
			home,
			simulate: false,
			credentials: pinned,
			publicOrigin: origin,
			readSecret: async (entry) =>
				entry === CD_SVID_SIGNING_KEY ? read(entry) : undefined,
		});
		if (!runtime.ok) return unavailable();
		try {
			const { ctx } = runtime.value;
			const staged = await stageReleaseApplication(
				runtime.value,
				scope.releaseId,
				scope.memberKey,
			);
			if (!staged.ok || staged.value.binding.freightId !== scope.freightId)
				return unavailable();
			const command = parseReleaseActionRequest({
				v: 1,
				verb: "propose",
				app: bindle,
				subjectId: scope.releaseId,
				expectedVersion: 0,
				idempotencyKey: "inspect",
				reason: "Inspect isolated qualification",
				params: { targetId: topologyDigest },
			});
			if (!command) return unavailable();
			const operators = access.operators(runtime.value, { controller });
			const subject = await operators.bind(runtime.value).current(command, ctx);
			const { cutover } = operators;
			if (
				!cutover ||
				subject?.version !== 0 ||
				subject.operation !== (scope.restoreSetId ? "restore" : "deploy")
			)
				return unavailable();
			const plan = {
				releaseId: scope.releaseId,
				targetId: subject.targetId,
				planDigest: subject.planDigest,
				recovery: !!scope.restoreSetId,
			};
			await start();
			const actions = await client.review(plan, () =>
				settings.confirm(structuredClone({ ...scope, ...plan })),
			);
			const cohort = {
				tenant,
				app: bindle,
				targetId: subject.targetId,
				capability: subject.operation,
			};
			const key = cohort.targetId + cohort.capability;
			const next = await activateYardGate(
				cutover,
				cohort,
				versions.get(key) ?? 0,
				async () => {
					const cwd = clients.administrator;
					const sessions = createCdOwnerSessions({ cwd, env: {} });
					try {
						if ((await sessions.establish(cwd)).status !== "established")
							return unavailable();
						const material = await sessions
							.credentials(cwd)
							.resolve("owner://HOBO_CD_OPERATOR_SESSION", "cd-operator");
						const data = z
							.strictObject({
								origin: z.literal(origin),
								token: z.string().regex(/^[!-~]{32,8192}$/u),
							})
							.parse(parseJsonObject(material.token ?? ""));
						const signal = AbortSignal.timeout(15000);
						const admin = await operators.authenticate(
							{ kind: "bearer", value: `Bearer ${data.token}` },
							signal,
						);
						if (!admin?.apps.includes(bindle)) return unavailable();
						return { ...ctx, principal: admin.principal, signal };
					} finally {
						await sessions.close();
					}
				},
				(change) =>
					settings.authorize(structuredClone({ ...scope, ...plan, ...change })),
			);
			versions.set(key, next);
			return {
				...actions,
				plan,
				ready: () =>
					actions.ready(scope.campId, scope.memberKey, scope.freightId),
			};
		} finally {
			await runtime.value.close();
		}
	}
	return {
		stop,
		async restart() {
			await stop();
			await start();
		},
		async adopt() {
			if (await openProductionController(home, tenant, credentials))
				return unavailable();
			try {
				await start();
				for (const { source, releaseId } of settings.inputs) {
					const pin = await inputs.inspect(bindle, source, {
						tenant,
						principal: { kind: "service", id: "qualification" },
						now: Date.now,
					});
					if (!pin || pin.releaseId !== releaseId) return unavailable();
					await client.adopt(source, pin.candidateId, releaseId);
				}
			} finally {
				await stop();
			}
		},
		runtime: inputs.runtime,
		async review(
			campId: CampId,
			yard: string,
			version: 0 | 1,
			freightId: string,
			revision: string,
			previous?: SetRecord,
			source?: SetRecord,
			restore?: SetRecord,
		) {
			const { releaseId, memberKey } = settings.inputs[version];
			const scope = {
				campId,
				yard,
				releaseId,
				memberKey,
				freightId,
				revision,
				predecessorId: previous?.setId ?? "none",
				...(source && {
					source: { campId: source.campId, setId: source.setId },
				}),
				...(restore && { restoreSetId: restore.setId }),
			};
			await settings.enroll(structuredClone(scope));
			return review(scope);
		},
	};
}
