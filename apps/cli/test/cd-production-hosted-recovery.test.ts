import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create, toJsonString } from "@bufbuild/protobuf";
import {
	ArtifactKind,
	ArtifactRefSchema,
	FreightOrigin,
	ReleaseRecordSchema,
} from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { projectReleaseUpgrade } from "@hobo/cd-core/compose";
import {
	parseRelease,
	ReleaseBindingRecordSchema,
	releaseId,
} from "@hobo/cd-core/freight";
import {
	fileIndexDigest,
	normalizeApplicationRelease,
} from "@hobo/cd-core/ingest";
import { planIdentity } from "@hobo/cd-core/promotion";
import { expect, it, onTestFinished } from "vitest";
import type { ManagedRelease } from "../src/_generated/cue/controller/types.js";
import { openProductionController } from "../src/cd-production-controller.js";
import { readHostedReceipt } from "../src/cd-release-hosts.js";
import {
	type ApplicationSources,
	stageReleaseApplication,
} from "../src/cd-release-sources.js";
import { openCdRuntime } from "../src/cd-runtime.js";
import {
	reviewedRead,
	reviewedWorker,
} from "./support/cd-controller-review.js";
import { configuration } from "./support/cd-production-controller.js";
import { activateYardGate } from "./support/cd-reviewed-gate.js";
import { cases, routes } from "./support/release-host-fixtures.js";

const hash = (s: string) => sha256Digest(Buffer.from(s));
const tenant = "local";
const app = "shop";
function revision(provider: "vercel" | "netlify", id: string, version: string) {
	const target: ManagedRelease["target"] =
		provider === "netlify"
			? {
					app,
					campId: "west",
					provider,
					environment: "production",
					account: "north",
					project: "store",
					resourceId: "https://checkout.netlify.app",
				}
			: {
					app,
					campId: "west",
					provider,
					environment: "production",
					account: "team_owned",
					project: "prj_owned",
					resourceId: "shop.example",
				};
	const bytes = Buffer.from(id);
	const files = new Map([["index.html", bytes]]);
	const content = fileIndexDigest(files);
	const parsed = parseRelease(
		JSON.stringify({
			v: 1,
			app,
			version,
			members: [
				{
					key: "web",
					os: "portable",
					arch: "universal",
					...(provider === "netlify"
						? { type: "static", entry: "index.html", content }
						: {
								type: "staged",
								entry: "",
								revision: {
									provider: target.provider,
									account: target.account,
									project: target.project,
									id,
								},
							}),
				},
			],
		}),
	);
	if (!parsed.ok) throw new Error("Missing staged revision");
	return {
		release: parsed.value,
		id: releaseId(parsed.value),
		revision: id,
		evidence: hash(id),
		bytes,
		files,
		content,
		target,
		freightId: "",
	};
}

it.each(["vercel", "netlify"] as const)(
	"restores the approved former %s deployment from persisted reviewed operations after a controller restart",
	async (provider) => {
		const home = await mkdtemp(join(tmpdir(), "reviewed-restore-"));
		onTestFinished(() => rm(home, { recursive: true, force: true }));
		const first = revision(provider, "dpl_first", "1.0.0");
		const second = revision(provider, "dpl_second", "2.0.0");
		const remote = routes(provider === "netlify" ? cases[0] : cases[1]);
		const origin = hash("source");
		const sources: ApplicationSources = {
			policy: {
				version: hash("policy"),
				required: "producer-verified",
				repository: "https://github.com/acme/shop",
				workflow: ".github/workflows/release.yml",
				ref: "refs/tags/v1",
				issuer: "https://token.actions.githubusercontent.com",
				builderId: "runner",
				signerIdentity: "release",
				maxAgeMs: 300000,
				clockSkewMs: 0,
			},
			authorize: async () => false,
			allowsOrigin: () => false,
			select: async () => undefined,
			verifyReleaseSelection: async ({ release, bindings }) =>
				[first, second].some(
					(entry) =>
						entry.id === releaseId(release) &&
						bindings[0]?.evidenceRefs.includes(entry.evidence),
				),
			retention: {
				residency: "west",
				async receipt(id, key) {
					const entry = [first, second].find((v) => v.id === id);
					if (provider === "netlify" && entry && key === "web")
						return {
							destination: "stage",
							source: {
								origin,
								evidence: [entry.evidence],
								artifact: create(ArtifactRefSchema, {
									name: key,
									kind: ArtifactKind.PACKAGE,
									digest: entry.content,
								}),
							},
						};
				},
				async authorize(scope) {
					const entry = [first, second].find((v) => v.id === scope.releaseId);
					if (provider === "netlify" && entry && scope.origin === origin)
						return {
							mode: "mirror",
							origin,
							digest: entry.content,
							signerEvidence: [entry.evidence],
							copyAllowed: true,
							residency: "west",
							dependencies: [],
						};
				},
			},
		};
		let now = Date.UTC(2026, 10, 1);
		const options = {
			home,
			cwd: home,
			env: {},
			simulate: false,
			now: () => now,
			http: remote.http,
			applicationSources: sources,
		};
		const opened = await openCdRuntime(options);
		if (!opened.ok) throw new Error(JSON.stringify(opened.reasons));
		let runtime = opened.value;
		onTestFinished(() => runtime.close());
		for (const item of [first, second]) {
			const { release, evidence } = item;
			if (provider === "netlify") {
				const { cd, ctx } = runtime;
				const prepared = await normalizeApplicationRelease(
					{
						release,
						memberKey: "web",
						payload: { kind: "directory", files: item.files },
					},
					{ tenant, artifacts: cd.artifacts },
					ctx,
				);
				if (!prepared.ok) throw new Error("Normalization failed");
				const { manifest, freightId } = prepared.value;
				item.freightId = freightId;
				await cd.artifacts.put(
					item.bytes,
					{
						name: "evidence",
						kind: ArtifactKind.PACKAGE,
						mediaType: "text/plain",
					},
					ctx,
				);
				const freight = await cd.freight.record(
					{ manifest, origin: FreightOrigin.SOURCE_DISCOVERY },
					ctx,
				);
				expect(freight.ok).toBe(true);
				remote.drafts.set(item.revision, item.bytes);
			}
			const result = await runtime.cd.releases.record(
				{
					release,
					bindings: [
						create(ReleaseBindingRecordSchema, {
							key: "web",
							freightId: item.freightId,
							evidenceRefs: [evidence],
						}),
					],
					selection: { kind: "manifest", ref: origin },
				},
				runtime.ctx,
			);
			expect(result).toMatchObject({ ok: true });
		}
		const projection = await projectReleaseUpgrade({
			tenant,
			store: runtime.store,
			async resolve(freight) {
				const match = [first, second].find(
					(entry) => entry.freightId === freight.freightId,
				);
				if (match)
					return {
						release: toJsonString(ReleaseRecordSchema, match.release),
						memberKey: "web",
						evidenceDigest: match.evidence,
					};
			},
			async verifyNormalized(release, key) {
				return (await stageReleaseApplication(runtime, releaseId(release), key))
					.ok;
			},
		});
		if (!projection.ok) throw new Error("Missing projection");
		const { camps, freight, holds } = projection.value;
		const legacyDigest = planIdentity({ camps, freight, holds });
		const versions = new Map<string, number>();
		async function run(
			entry: typeof first,
			predecessorId: string,
			generation: number,
			restore?: { priorOperationId: string; currentOperationId: string },
		) {
			const issuedAt = ++now;
			const active: ManagedRelease = {
				...configuration(entry.id, entry.evidence, issuedAt),
				target: entry.target,
				revision: entry.revision,
				...(provider === "netlify" && { deployId: entry.revision }),
				credentialRef: "owner://WEB_HOST",
				runtime: provider === "vercel" ? "vercel" : "static",
				predecessorId,
				stateVersion: predecessorId,
				generation,
				...(restore && { selectionJson: JSON.stringify(restore) }),
			};
			const { expiresAt } = active;
			const credentials = {
				async resolve(ref: string) {
					if (ref === active.credentialRef) return { token: "scoped-token" };
					if (ref === "owner://HOBO_CD_RELEASE_CONTROLLER")
						return { token: JSON.stringify({ tenant, v: 1, active }) };
					if (ref !== "owner://HOBO_CD_OPERATOR_HOST")
						throw new Error("Unexpected owner reference");
					return {
						token: JSON.stringify({
							tenant,
							v: 1,
							audience: "cd-operator",
							origin: "https://acme.example",
							grants: [
								["author", "proposal-agent"],
								["approver", "approver"],
								["executor", "executor"],
								["responder", "incident-operator"],
							].map(([actor, role]) => ({
								actor,
								role,
								apps: [app],
								sessionDigest: hash(String(actor)),
								issuedAt,
								expiresAt,
							})),
						}),
					};
				},
			};
			const controller = await openProductionController(
				home,
				tenant,
				credentials,
			);
			if (!controller?.runtime.hostedRelease) throw new Error("Missing host");
			await runtime.close();
			const restart = await openCdRuntime({
				...options,
				...controller.runtime,
				hostedRelease: {
					...controller.runtime.hostedRelease,
					fetchImpl: remote.fetchImpl,
				},
				credentials,
			});
			if (!restart.ok) throw new Error(JSON.stringify(restart.reasons));
			runtime = restart.value;
			const bound = controller.bind(runtime);
			const { base, targetId, service, command, inspect, tick, planDigest } =
				await reviewedWorker(
					runtime,
					bound,
					entry.id,
					restore ? "responder" : "executor",
				);
			if (!controller.cutover) throw new Error("Missing gate");
			const proposal = await service.dispatch(
				{
					...base,
					verb: "propose",
					idempotencyKey: `propose${generation}`,
					expectedVersion: 0,
					params: { targetId },
				},
				{ ...runtime.ctx, principal: { kind: "user", id: "author" } },
			);
			expect(proposal.reason).toBe("ACCEPTED");
			expect(
				(await command("approve", `approve${generation}`, "approver")).reason,
			).toBe("ACCEPTED");
			const capability = restore
				? "restore"
				: provider === "vercel"
					? "promote"
					: "publish";
			const gate: NonNullable<ManagedRelease["gate"]> = {
				legacyDigest,
				approvals: hash("approved"),
				retention: hash("retained"),
				recovery: hash("recovery"),
				observedRevision: predecessorId,
				expectedRevision: predecessorId,
				generation: generation + 1,
				version: 0,
				approvedAt: now,
				expiresAt,
				allowed: true,
				credentialsReady: true,
				writers: [{ version: 2, drained: false }],
				administrator: "admin",
			};
			active.gate = gate;
			const next = await activateYardGate(
				controller.cutover,
				{ tenant, app, targetId, capability },
				versions.get(capability) ?? 0,
				async () => ({
					...runtime.ctx,
					principal: { kind: "user", id: "admin" },
				}),
				async ({ action, version, comparison }) => {
					gate.version = version;
					if (action === "compare" || action === "worker") {
						gate.approvedAt = ++now;
						return;
					}
					const approval = hash(action + targetId + generation);
					gate.change = {
						approval,
						mode:
							action === "stop"
								? "stopped"
								: action === "shadow"
									? "shadow"
									: "enabled",
						...(comparison && { comparison }),
						proposer: hash("author"),
						approver: hash("approver"),
						approvedAt: now,
						expiresAt,
					};
					return approval;
				},
			);
			versions.set(capability, next);
			const plan = (actor: string) =>
				reviewedRead(runtime, {
					planId: planDigest,
					actor,
					details: controller.details,
				});
			expect(await plan("executor")).toMatchObject({
				nextActions: restore ? [] : ["execute"],
			});
			expect(await plan("responder")).toMatchObject({
				nextActions: restore ? ["recover"] : [],
			});
			if (restore) {
				expect((await command("execute", "normal", "executor")).reason).toBe(
					"APPROVAL_REQUIRED",
				);
				expect((await command("recover", "wrong", "executor")).reason).toBe(
					"DENIED",
				);
				const pinned = JSON.stringify(restore);
				active.selectionJson = JSON.stringify({
					...restore,
					currentOperationId: hash("other"),
				});
				expect(await inspect()).toBeUndefined();
				active.selectionJson = pinned;
				const credential = active.credentialRef;
				active.credentialRef = "owner://OTHER_PROJECT";
				expect(await inspect()).toBeUndefined();
				active.credentialRef = credential;
				expect(remote.writes).toHaveLength(2);
			}
			const act = (id: string) =>
				command(
					restore ? "recover" : "execute",
					id + generation,
					restore ? "responder" : "executor",
				);
			const start = now;
			const result = await act("send");
			expect(result.reason).toBe("ACCEPTED");
			expect(await act("send")).toEqual(result);
			expect(remote.writes).toHaveLength(generation);
			await tick();
			const operationId = result.operationId;
			if (!operationId) throw new Error("Missing operation");
			expect(
				await readHostedReceipt({ tenant, store: runtime.store }, operationId),
			).toMatchObject({
				remoteReceipt: entry.revision,
				observedVersion: entry.revision,
			});
			now += 61000;
			active.history = [1, 30001, 60001].map((offset) => ({
				operationId,
				evidenceDigest: hash(String(offset)),
				revision: entry.revision,
				observedAt: start + offset,
				windowStart: start + offset - 1,
				windowEnd: start + offset,
				numerator: 4,
				denominator: 4,
			}));
			await tick();
			expect(await reviewedRead(runtime, { operationId })).toMatchObject({
				state: "accepted",
				reasons: [],
				desired: [{ rolloutStatus: "READY" }],
			});
			expect(remote.writes).toHaveLength(generation + 1);
			return operationId;
		}
		const priorOperationId = await run(
			first,
			provider === "vercel" ? "dpl_old" : "stable",
			0,
		);
		const currentOperationId = await run(second, first.revision, 1);
		await run(first, second.revision, 2, {
			priorOperationId,
			currentOperationId,
		});
		expect(remote.writes).toEqual(["POST", "POST", "POST"]);
	},
	120_000,
);
