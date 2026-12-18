import { PromotionState } from "../_generated/cd_pb.js";
import {
	parsePreviewHead,
	parsePreviewObservation,
	parsePreviewPolicy,
	parsePreviewReservation,
} from "../_generated/cue/review/parse.js";
import type {
	PreviewPolicy as Policy,
	PreviewHead,
	PreviewObservation,
	PreviewReservation,
} from "../_generated/cue/review/types.js";
import type {
	CampId,
	CdAuthorizer,
	CdContext,
	FreightId,
	FreightLedger,
	PreviewEnvironments,
	PromotionService,
} from "../ports.js";
import { previewCampIdFor, previewPromotionIdFor } from "./ids.js";
import { digestOf } from "./journal.js";

export type PreviewPolicy = Readonly<Policy & { sourceCampId: CampId }>;
type Owner = Pick<
	PreviewAllocation,
	"tenant" | "repository" | "pull" | "sourceCampId"
>;
export type PreviewAllocation = Readonly<
	PreviewReservation & {
		campId: CampId;
		freightId: FreightId;
		sourceCampId: CampId;
	}
>;
type Head = Readonly<PreviewHead>;
type Observation = Readonly<PreviewObservation>;
export interface PreviewHost {
	head(owner: Owner): Promise<Head>;
	inventory(owner: Owner): Promise<readonly PreviewAllocation[]>;
	reserve(
		allocation: PreviewAllocation,
		portfolioLimitMicros: number,
	): Promise<"reserved" | "over-budget" | "conflict">;
	observe(allocation: PreviewAllocation): Promise<Observation>;
	publishIfCurrent(allocation: PreviewAllocation): Promise<boolean>;
	release(allocation: PreviewAllocation): Promise<"released" | "draining">;
}
type Services = Readonly<{
	promotions: PromotionService & PreviewEnvironments;
	freight: FreightLedger;
	authorizer: CdAuthorizer;
	host: PreviewHost;
}>;
type Change = Readonly<{
	pull: number;
	build?: { commit: string; freightId: FreightId } | { failed: true };
}>;
function scope(
	owner: Owner,
	freightId: FreightId,
	commit: string,
	zone: string,
) {
	const key = digestOf({ ...owner, freightId, commit });
	const namespace = `pr-${key.slice(7, 39)}`;
	return {
		campId: previewCampIdFor(owner.tenant, owner.sourceCampId, `pr-v1:${key}`),
		hostname: `${namespace}.${zone}`,
		dataNamespace: `${namespace}-data`,
		credentialNamespace: `${namespace}-secrets`,
		seed: "synthetic" as const,
		freightId,
		commit,
	};
}
function keyOf(a: PreviewAllocation) {
	const { tenant, repository, pull, sourceCampId, commit, freightId } = a;
	return `pr-v1:${digestOf({
		tenant,
		repository,
		pull,
		sourceCampId,
		commit,
		freightId,
	})}`;
}
function owns(a: PreviewAllocation, o: Owner, zone: string) {
	const expected = {
		...o,
		...scope(o, a.freightId, a.commit, zone),
		expiresAtMs: a.expiresAtMs,
		ceilingMicros: a.ceilingMicros,
	};
	parsePreviewReservation(a);
	return digestOf(expected) === digestOf(a);
}

export async function reconcilePullRequest(
	d: Services,
	policy: PreviewPolicy,
	change: Change,
	ctx: CdContext,
) {
	policy = structuredClone(policy);
	change = structuredClone(change);
	parsePreviewPolicy(policy);
	if (
		ctx.tenant !== policy.tenant ||
		!Number.isSafeInteger(change.pull) ||
		change.pull < 1 ||
		change.pull > 4294967295 ||
		policy.zone.length > 211 ||
		!Number.isFinite(new Date(ctx.now() + policy.ttlMs).getTime())
	)
		throw new Error("Invalid preview policy or tenant");
	const { repository, sourceCampId, tenant, zone } = policy;
	const owner = { repository, sourceCampId, tenant, pull: change.pull };
	const { host, promotions } = d;
	const grant = await d.authorizer.authorize(
		"preview.create",
		{ ...owner, intent: "preview" },
		ctx,
	);
	if (grant.ok !== true || grant.value.proposalOnly !== false)
		throw new Error("Preview control refused");
	const inventory = async () => {
		const all = await host.inventory(owner);
		if (!all.every((a) => owns(a, owner, zone)))
			throw new Error("Preview ownership mismatch");
		return all;
	};
	const observe = async (a: PreviewAllocation) =>
		parsePreviewObservation(await host.observe(a));
	const cleanup: CampId[] = [];
	const draining = new Set<CampId>();
	const stop = async (a: PreviewAllocation) => {
		draining.add(a.campId);
		await promotions.expirePreviews(ctx, a.campId);
		if ((await promotions.listPreviews()).some((p) => p.campId === a.campId))
			return;
		if ((await host.release(a)) === "released") cleanup.push(a.campId);
	};
	const status = async (reason: string) => {
		const rows = [];
		for (const a of await inventory()) {
			const seen = await observe(a);
			const promotion = await promotions.get(
				previewPromotionIdFor(tenant, keyOf(a)),
			);
			const live =
				!draining.has(a.campId) &&
				seen.published &&
				seen.state === "ready" &&
				promotion?.state === PromotionState.PROMOTED &&
				ctx.now() < a.expiresAtMs;
			rows.push({
				campId: a.campId,
				commit: a.commit,
				freightId: a.freightId,
				expiresAtMs: a.expiresAtMs,
				cleanup:
					draining.has(a.campId) ||
					seen.state === "draining" ||
					a.expiresAtMs <= ctx.now()
						? "retry"
						: "active",
				residualMicros: seen.residualMicros,
				url: live ? `https://${a.hostname}` : null,
			});
		}
		return { reason, released: cleanup, previews: rows };
	};
	const head = parsePreviewHead(await host.head(owner));
	for (const a of await inventory()) {
		const seen = await observe(a);
		if (
			head.state !== "open" ||
			!head.trusted ||
			ctx.now() >= a.expiresAtMs ||
			seen.state === "draining" ||
			seen.state === "failed" ||
			(!seen.published && a.commit !== head.commit)
		)
			await stop(a);
	}
	if (head.state !== "open" || !head.trusted)
		return status(head.state === "open" ? "untrusted" : head.state);
	const build = change.build;
	if (build && "failed" in build) return status("build-failed");
	let candidate = (await inventory()).find((a) => a.commit === head.commit);
	if (build) {
		if (build.commit !== head.commit || !/^[a-f0-9]{40}$/u.test(build.commit))
			return status("superseded");
		if (candidate && candidate.freightId !== build.freightId)
			return status("conflicting-build");
		if (!candidate) {
			const allocated = {
				...owner,
				...scope(owner, build.freightId, build.commit, zone),
				expiresAtMs: ctx.now() + policy.ttlMs,
				ceilingMicros: policy.maximumPerLaunchMicros,
			};
			if (allocated.ceilingMicros > policy.limitMicros)
				return status("over-budget");
			candidate = allocated;
		}
	}
	if (!candidate) return status("awaiting-build");
	const { freightId, commit, expiresAtMs } = candidate;
	const source = (await d.freight.get(freightId))?.manifest?.source;
	if (
		!source ||
		source.repository !== repository ||
		source.ref !== `refs/pull/${owner.pull}/head` ||
		source.commit !== commit ||
		(await d.freight.isUsable(freightId)) !== true
	)
		return status("unverified-freight");
	const key = keyOf(candidate);
	const promotionId = previewPromotionIdFor(tenant, key);
	const current = await promotions.get(promotionId);
	const candidateId = candidate.campId;
	if (
		current &&
		(!(await promotions.listPreviews()).some((p) => p.campId === candidateId) ||
			draining.has(candidate.campId))
	)
		return status("retired");
	if (!current) {
		parsePreviewReservation(candidate);
		const reserved = await host.reserve(candidate, policy.limitMicros);
		if (reserved !== "reserved") return status(reserved);
		const ttlMs = expiresAtMs - ctx.now();
		if (ttlMs <= 0) {
			await stop(candidate);
			return status("expired");
		}
		const result = await promotions.createPreview(
			{ sourceCampId, freightId, ttlMs, idempotencyKey: key },
			ctx,
		);
		if (result.ok !== true) {
			await stop(candidate);
			return status("promotion-refused");
		}
	}
	await promotions.tick(ctx, { promotionId });
	const promotion = await promotions.get(promotionId);
	const observed = await observe(candidate);
	const latest = parsePreviewHead(await host.head(owner));
	if (
		latest.state !== "open" ||
		!latest.trusted ||
		latest.commit !== commit ||
		ctx.now() >= expiresAtMs ||
		!promotion ||
		promotion.state >= PromotionState.ROLLED_BACK ||
		observed.state === "failed" ||
		observed.state === "draining" ||
		(await d.freight.isUsable(freightId)) !== true
	) {
		if (
			!observed.published ||
			latest.state !== "open" ||
			!latest.trusted ||
			latest.commit === commit ||
			ctx.now() >= expiresAtMs
		)
			await stop(candidate);
		return status("cancelled-or-unhealthy");
	}
	if (promotion.state !== PromotionState.PROMOTED || observed.state !== "ready")
		return status("provisioning");
	const predecessors: PreviewAllocation[] = [];
	for (const a of await inventory())
		if (
			a.campId !== candidate.campId &&
			a.commit !== commit &&
			(await observe(a)).published
		)
			predecessors.push(a);
	const granted = await host.publishIfCurrent(candidate);
	const publication = granted === true ? await observe(candidate) : undefined;
	if (ctx.now() >= expiresAtMs) {
		await stop(candidate);
		return status("expired");
	}
	if (!publication) return status("superseded");
	if (!publication.published || publication.state !== "ready")
		return status("publication-unconfirmed");
	for (const a of predecessors) await stop(a);
	return status("ready");
}
