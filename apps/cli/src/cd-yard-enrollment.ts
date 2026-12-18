import { open, rename, unlink } from "node:fs/promises";
import type { CredentialResolver } from "@hobo/cd-core";
import { planIdentity } from "@hobo/cd-core/promotion";
import { asCamp } from "@hobo/cd-core/rollout";
import { parseBudgetPolicyDocumentJson } from "@hobo/core";
import {
	parseYardAssignment,
	parseYardProfile,
	parseYardRecord,
} from "./_generated/cue/controller/parse.js";
import type {
	YardAssignment,
	YardProfile,
	YardRecord,
} from "./_generated/cue/controller/types.js";
import { enrollYard, yardSelection } from "./cd-production-yard.js";
import { orderedReleaseInputs } from "./cd-release-graph.js";
import {
	type CdReleaseClient,
	createCdOwnerSessions,
} from "./cd-release-session.js";
import type { CdRuntime } from "./cd-runtime.js";
import { inspectYard } from "./cd-yard-inspect.js";
import {
	readYardRecord,
	yardController,
	yardRecordPath,
	yardScope,
} from "./cd-yard-profile.js";

type Runtime = Pick<CdRuntime, "cd" | "ctx">;

class EnrollmentRefusal extends Error {}

function refuse(remediation: string): never {
	throw new EnrollmentRefusal(remediation);
}

async function ownerProfile(credentials: CredentialResolver, tenant: string) {
	const { token } = await credentials.resolve(
		"owner://HOBO_CD_RELEASE_CONTROLLER",
		"cd-controller",
	);
	if (!token) return refuse("Set a YardProfile in the CD owner store.");
	const profile = parseYardProfile(parseBudgetPolicyDocumentJson(token));
	if (profile.tenant !== tenant)
		return refuse("Use the tenant selected by the owner profile.");
	return profile;
}

function checkPolicy(
	profile: YardProfile,
	candidate: YardAssignment,
	now: number,
) {
	const { policy } = profile.yard;
	const { quote, gate } = policy;
	if (
		policy.observedAt > now ||
		policy.expiresAt <= now ||
		quote.expiresAt <= now ||
		quote.costMinor !== policy.costMinor ||
		quote.currency !== policy.currency ||
		quote.reservedMinor < quote.costMinor ||
		quote.reservedMinor > policy.ceilingMinor ||
		(gate &&
			(gate.expectedRevision !== candidate.predecessorId ||
				gate.observedRevision !== candidate.predecessorId ||
				gate.approvedAt > now ||
				gate.expiresAt <= now))
	)
		refuse(
			"Refresh the owner policy, price and gate evidence for the current Set.",
		);
}

async function derive(
	runtime: Runtime,
	home: string,
	station: string | undefined,
	profile: YardProfile,
	releaseId: string,
) {
	const { yard } = profile;
	const { selectionJson, ...assignment } = await inspectYard(
		runtime,
		home,
		asCamp(yard.campId),
		releaseId,
		yard.memberKey,
		station,
		yard,
	);
	const { kind } = yardSelection.parse(
		parseBudgetPolicyDocumentJson(selectionJson),
	);
	const candidate = parseYardAssignment({
		...assignment,
		kind,
		scopeDigest: yardScope(profile, { ...assignment, kind }),
	});
	checkPolicy(profile, candidate, runtime.ctx.now());
	const rows = orderedReleaseInputs(yardController(profile, candidate));
	if (!rows) return refuse("Review the owner's Yard step policy.");
	await enrollYard(home, rows).verify();
	return candidate;
}

function nextRecord(previous: YardRecord, current?: YardAssignment) {
	return parseYardRecord({
		v: 1,
		sequence: previous.sequence + 1,
		...(current && { current }),
		...(previous.current && { previous: previous.current }),
	});
}

async function replace(
	home: string,
	expected: YardRecord,
	record: YardRecord,
	recheck: () => Promise<void>,
) {
	const path = yardRecordPath(home);
	const temporary = `${path}.next`;
	const file = await open(temporary, "wx", 0o600);
	let replaced = false;
	try {
		try {
			await file.writeFile(JSON.stringify(record));
			await file.sync();
		} finally {
			await file.close();
		}
		await recheck();
		if (planIdentity(await readYardRecord(home)) !== planIdentity(expected))
			refuse("Another enrollment changed this Camp. Preview it again.");
		await rename(temporary, path);
		replaced = true;
		if (process.platform !== "win32") {
			const directory = await open(home, "r");
			try {
				await directory.sync();
			} finally {
				await directory.close();
			}
		}
	} finally {
		if (!replaced) await unlink(temporary);
	}
}

export async function runYardEnrollment(
	runtime: Runtime,
	home: string,
	client: CdReleaseClient,
	request: string,
	review?: string,
) {
	const { cd, ctx } = runtime;
	const sessions = client.credentials
		? undefined
		: createCdOwnerSessions(client);
	let remediation =
		"Sign in to the CD owner store and configure a single YardProfile in HOBO_CD_RELEASE_CONTROLLER. Existing active or steps entries are never overwritten.";
	try {
		if (
			sessions &&
			(await sessions.establish(client.cwd, "cd")).status !== "established"
		)
			return refuse(remediation);
		const credentials =
			client.credentials ?? sessions?.credentials(client.cwd, "cd");
		if (!credentials) return refuse(remediation);
		const profile = await ownerProfile(credentials, ctx.tenant);
		const { yard } = profile;
		remediation =
			"Check the private enrollment file and the owner and permissions of HOBO_HOME.";
		const before = await readYardRecord(home);
		for (const entry of [before.current, before.previous]) {
			if (
				entry &&
				(entry.tenant !== ctx.tenant ||
					entry.target.app !== yard.app ||
					entry.target.campId !== yard.campId ||
					entry.memberKey !== yard.memberKey)
			)
				return refuse(
					"Use the original tenant, application, Camp and member. This home is enrolled for a different target.",
				);
		}
		if (request === "restore" && !before.sequence)
			return refuse("There is no earlier enrollment to restore.");
		const releaseId =
			request === "restore" ? before.previous?.releaseId : request;
		remediation =
			"Check the eligible release and member, owner profile, registered Station and Junction, topology and grant digests, and each service binding.";
		const candidate = releaseId
			? await derive(runtime, home, client.env.HOBO_STATION, profile, releaseId)
			: undefined;
		const unchanged =
			candidate &&
			before.current &&
			planIdentity(candidate) === planIdentity(before.current);
		const after = unchanged ? before : nextRecord(before, candidate);
		const reviewDigest = planIdentity([
			"yard-enrollment-v1",
			request,
			profile,
			before,
			after,
		]);
		if (review !== undefined) {
			if (review !== reviewDigest)
				return refuse(
					"The reviewed enrollment no longer matches. Preview again without a review digest.",
				);
			if (!unchanged) {
				remediation =
					"Check Camp management permission, private file permissions and any concurrent enrollment. Preview again.";
				const permission = await cd.authorizer.authorize(
					"camp.manage",
					{ campId: yard.campId },
					ctx,
				);
				if (!permission.ok || permission.value.proposalOnly)
					return refuse("Sign in as an owner allowed to manage this Camp.");
				await replace(home, before, after, async () => {
					if (
						planIdentity(await ownerProfile(credentials, ctx.tenant)) !==
						planIdentity(profile)
					)
						return refuse("The owner profile changed. Preview again.");
					if (
						candidate &&
						planIdentity(
							await derive(
								runtime,
								home,
								client.env.HOBO_STATION,
								profile,
								candidate.releaseId,
							),
						) !== planIdentity(candidate)
					)
						return refuse("The release or destination changed. Preview again.");
					ctx.signal?.throwIfAborted();
				});
			}
		}
		const state = unchanged ? "unchanged" : review ? "installed" : "preview";
		return {
			ok: true,
			data: {
				state,
				reviewDigest,
				tenant: ctx.tenant,
				campId: yard.campId,
				previousRelease: before.current?.releaseId ?? null,
				assignment: candidate ?? null,
				topologyDigest: yard.topologyDigest,
				grantsDigest: yard.grantsDigest,
				requireProbe: yard.requireProbe ?? false,
				...(candidate && {
					policyDigest: yard.policy.policyDigest,
					expiresAt: Math.min(
						yard.policy.expiresAt,
						yard.policy.quote.expiresAt,
					),
					windowOpen: yard.policy.windowOpen,
					rollbackHeld: yard.policy.rollbackHeld,
					currency: yard.policy.currency,
					costMinor: yard.policy.costMinor,
					ceilingMinor: yard.policy.ceilingMinor,
				}),
				next:
					state === "preview"
						? `hobo deploy camp enroll ${request} ${reviewDigest}`
						: candidate
							? "Start the CD host or reload it with SIGHUP. Check readiness before proposing this release for independent approval."
							: "Stop the CD host if no other inputs are configured. Otherwise reload with SIGHUP. Workloads remain unchanged.",
			},
		} as const;
	} catch (error) {
		return {
			ok: false,
			remediation:
				error instanceof EnrollmentRefusal ? error.message : remediation,
		} as const;
	} finally {
		await sessions?.close();
	}
}
