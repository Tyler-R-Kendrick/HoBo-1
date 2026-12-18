import { create } from "@bufbuild/protobuf";
import { parseOwnerCredentialLocator } from "@hobo/secrets-locators/owner-credentials";
import { PreviewEnvironmentRecordSchema } from "../_generated/cd_pb.js";
import { digestHex, parseDigest } from "../artifacts/digest.js";
import type { ReleaseDispatch } from "../authz/release.js";
import { refuse } from "../freight/reasons.js";
import type {
	CdBase,
	CdContext,
	Digest,
	Outcome,
	ReconcilerLease,
} from "../ports.js";
import {
	createReleaseOperations,
	type OperationAuthority,
	type OperationRef,
	releaseOperationId,
} from "../reconcile/release-operations.js";
import { previewCampIdFor } from "./ids.js";
import { digestOf, iso, toJsonValue } from "./journal.js";
import {
	type PreviewHead,
	type PreviewLease,
	previewKey,
	previewLeases,
	safeHead,
	samePullRequest,
} from "./preview-leases.js";
import type { ReviewedPlan } from "./release-plan.js";

export type { PreviewHead, PreviewLease } from "./preview-leases.js";

export type PreviewSettings = Readonly<{
	access: "private" | "team";
	data: "synthetic";
	settingsDigest: Digest;
	secrets: readonly string[];
	domain: string;
	ttlMs: number;
	freightId?: string;
	existingId?: Digest;
}>;

export function previewConfigDigest(
	tenant: string,
	head: PreviewHead,
	settings: PreviewSettings,
) {
	return digestOf({ namespace: previewKey(tenant, head), settings });
}

export type PreviewReview = Readonly<{
	plan: ReviewedPlan;
	stepId: string;
	settings: PreviewSettings;
	fork: boolean;
	currentRevision: string;
	currentCycle?: number;
	maxTtlMs: number;
	quotaMinor: number;
	maxActive: number;
}>;

type Action = "preview" | "retire-preview";

export type PreviewObservation = Readonly<{
	status: "ready" | "pending" | "failed" | "absent";
	leaseId: Digest;
	targetId: Digest;
	releaseId: Digest;
	revision: string;
	configDigest: Digest;
	existingId: Digest | "";
	evidenceDigest: Digest;
	resources: readonly Readonly<{ id: Digest; owner: Digest | null }>[];
	url?: string;
}>;

export type ReleasePreviewHost = Readonly<{
	review(
		head: PreviewHead,
		action: Action,
		ctx: CdContext,
	): Promise<PreviewReview | undefined>;
	dispatch(request: ReleaseDispatch, ctx: CdContext): Promise<boolean>;
	controller(head: PreviewHead, ctx: CdContext): Promise<ReconcilerLease>;
	holds: OperationAuthority["holds"];
	inspect(lease: PreviewLease, ctx: CdContext): Promise<PreviewObservation>;
	allocateNoBuild(
		lease: PreviewLease,
		settings: PreviewSettings,
		url: string,
		ref: OperationRef,
		ctx: CdContext,
	): Promise<Digest>;
	retireOwned(
		lease: PreviewLease,
		ref: OperationRef,
		ctx: CdContext,
	): Promise<Digest>;
}>;

export type PreviewResult = PreviewLease & Readonly<{ url?: string }>;

const denied = () =>
	refuse(
		"REVOKED",
		"Preview scope or reviewed policy is invalid",
		"Review the exact PR head, test data, target, access, budget and expiry",
	);
const unavailable = () =>
	refuse(
		"UNKNOWN_OUTCOME",
		"Preview ownership or result is unconfirmed",
		"Reconcile the lease against the provider before retrying",
	);
const positive = (value: number) => Number.isSafeInteger(value) && value > 0;

function checkedHead(input: PreviewHead) {
	const head = toJsonValue(input);
	if (
		!safeHead(head) ||
		Object.keys(head).length !== (head.cycle === undefined ? 4 : 5)
	)
		return undefined;
	return scopeOf(head);
}

const settingsKeys = new Set([
	"access",
	"data",
	"settingsDigest",
	"secrets",
	"domain",
	"ttlMs",
	"freightId",
	"existingId",
]);
function validSettings(review: PreviewReview) {
	const { settings: s } = review;
	try {
		return (
			Object.keys(s).every((key) => settingsKeys.has(key)) &&
			s.secrets.length <= 256 &&
			new Set(s.secrets).size === s.secrets.length &&
			(review.fork === false ||
				(review.fork === true && s.secrets.length === 0)) &&
			s.secrets.every((ref) => parseOwnerCredentialLocator(ref) === ref) &&
			(s.access === "team" || s.access === "private") &&
			s.data === "synthetic" &&
			s.domain.length <= 190 &&
			/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u.test(
				s.domain,
			) &&
			!!parseDigest(s.settingsDigest) &&
			(s.existingId === undefined || !!parseDigest(s.existingId)) &&
			(s.freightId
				? /^[A-Za-z0-9][A-Za-z0-9._:-]{0,252}$/u.test(s.freightId)
				: !!s.existingId) &&
			positive(review.maxTtlMs) &&
			positive(s.ttlMs) &&
			s.ttlMs <= review.maxTtlMs &&
			positive(review.maxActive) &&
			Number.isSafeInteger(review.quotaMinor) &&
			review.quotaMinor >= 0
		);
	} catch {
		return false;
	}
}

function address(lease: PreviewLease, review: PreviewReview) {
	return `https://pv-${digestHex(lease.id).slice(0, 48)}.${review.settings.domain}`;
}

function observed(
	lease: PreviewLease,
	result: PreviewObservation,
	review: PreviewReview,
) {
	const owned = new Set<Digest>();
	const ids = new Set<Digest>();
	for (const { id, owner } of result.resources) {
		if (
			!parseDigest(id) ||
			ids.has(id) ||
			(owner !== null && !parseDigest(owner))
		)
			throw new Error("Invalid preview inventory");
		ids.add(id);
		if (owner === lease.id && !lease.existingId) owned.add(id);
	}
	if (
		!["ready", "pending", "failed", "absent"].includes(result.status) ||
		result.leaseId !== lease.id ||
		result.revision !== lease.revision ||
		result.configDigest !== lease.configDigest ||
		result.targetId !== lease.targetId ||
		result.releaseId !== lease.releaseId ||
		result.existingId !== lease.existingId ||
		!parseDigest(result.evidenceDigest) ||
		(result.status === "absent" && owned.size !== 0) ||
		(result.status === "ready" &&
			(result.url !== address(lease, review) ||
				(!lease.existingId && owned.size === 0)))
	)
		throw new Error("Preview proof does not match");
	return {
		owned: [...owned].sort(),
		status: result.status,
		evidenceDigest: result.evidenceDigest,
	};
}

function scopeOf(lease: PreviewHead): PreviewHead {
	const { repository, pr, revision, sourceCampId } = lease;
	const base = { repository, pr, revision, sourceCampId };
	return lease.cycle === undefined ? base : { ...base, cycle: lease.cycle };
}

export function previewEnvironment(lease: PreviewLease) {
	return create(PreviewEnvironmentRecordSchema, {
		campId: lease.campId,
		sourceCampId: lease.sourceCampId,
		freightId: lease.freightId,
		ttlMs: BigInt(lease.ttlMs),
		expiresAt: iso(lease.expiresAt),
		createdBy: "system:release-preview",
		source: {
			repository: lease.repository,
			commit: lease.revision,
			ref: `refs/pull/${lease.pr}/head`,
		},
	});
}

export function createReleasePreviews(d: CdBase, host: ReleasePreviewHost) {
	const journal = previewLeases(d);
	const { tenant } = d;
	const find = async (id: Digest) => (await journal.read()).leases.get(id);
	async function approved(head: PreviewHead, action: Action, ctx: CdContext) {
		if (!tenant || ctx.tenant !== tenant || ctx.signal?.aborted)
			return undefined;
		const received = await host.review(head, action, ctx);
		if (!received || !validSettings(received)) return undefined;
		const review = {
			...received,
			settings: Object.freeze({
				...received.settings,
				secrets: Object.freeze([...received.settings.secrets]),
			}),
		};
		const { plan, stepId, settings } = review;
		const releaseId = parseDigest(plan.releaseId);
		const step = plan.assignments.find((row) => row.stepId === stepId);
		if (
			!step ||
			!releaseId ||
			plan.tenant !== tenant ||
			ctx.now() >= plan.expiresAt ||
			step.operation !== action ||
			step.target.campId !== head.sourceCampId ||
			step.target.environment !== "preview" ||
			step.configDigest !== previewConfigDigest(tenant, head, settings) ||
			step.secretVersionDigests.length !== settings.secrets.length ||
			!Number.isSafeInteger(step.costMinor) ||
			step.costMinor < 0 ||
			step.costMinor > plan.ceilingMinor ||
			(action === "preview" &&
				(review.currentRevision !== head.revision ||
					review.currentCycle !== head.cycle))
		)
			return undefined;
		const authorization = {
			plan,
			targetId: step.targetId,
			stepId,
			operation: action,
			costMinor: step.costMinor,
		};
		if (!(await host.dispatch({ ...authorization, action: "execute" }, ctx)))
			return undefined;
		const id = previewKey(tenant, head);
		const key = `${action}-${digestHex(id)}`;
		const request = {
			plan,
			targetId: step.targetId,
			stepId,
			action: key,
			requestDigest: digestOf({
				id,
				releaseId,
				configDigest: step.configDigest,
				action,
			}),
			idempotencyKey: key,
		};
		const controller = await host.controller(head, ctx);
		if (
			controller.campId !== head.sourceCampId ||
			controller.fence <= 0n ||
			ctx.now() >= controller.expiresAtMs ||
			!(await host.holds(controller, request, ctx))
		)
			return undefined;
		return { review, step, releaseId, authorization, controller, request };
	}
	type Approved = NonNullable<Awaited<ReturnType<typeof approved>>>;

	function operationsFor(lease: PreviewLease, approval: Approved) {
		const { authorization } = approval;
		const creating = authorization.operation === "preview";
		return createReleaseOperations(d.store, {
			tenant,
			holds: (...args) => host.holds(...args),
			async authorize(_request, decision, c) {
				const current = await find(lease.id);
				return (
					!!current &&
					(creating
						? current.state === "opening" && c.now() < current.expiresAt
						: current.state === "closing") &&
					(await host.dispatch({ ...authorization, action: decision }, c))
				);
			},
		});
	}
	async function perform(
		lease: PreviewLease,
		approval: Approved,
		ctx: CdContext,
	) {
		const { review, authorization, controller, request } = approval;
		const creating = authorization.operation === "preview";
		const operations = operationsFor(lease, approval);
		const prior = await operations.read(releaseOperationId(request), ctx);
		const retry =
			prior.ok &&
			(prior.value.status === "uncertain" ||
				(prior.value.status === "running" &&
					prior.value.fence < controller.fence));
		return operations.perform(
			request,
			controller,
			{
				idempotent: true,
				async observe() {
					const { status, owned, evidenceDigest } = observed(
						lease,
						await host.inspect(lease, ctx),
						review,
					);
					if (status === "pending") return { status: "unknown" };
					if (creating && status === "failed") return { status: "unknown" };
					return {
						status: (creating ? status === "ready" : owned.length === 0)
							? "accepted"
							: "absent",
						evidenceDigest,
					};
				},
				async send(ref) {
					if (creating)
						return host.allocateNoBuild(
							lease,
							review.settings,
							address(lease, review),
							ref,
							ctx,
						);
					const proof = observed(lease, await host.inspect(lease, ctx), review);
					if (proof.status === "pending")
						throw new Error("Allocation in progress");
					if (!proof.owned.length) return proof.evidenceDigest;
					return host.retireOwned({ ...lease, owned: proof.owned }, ref, ctx);
				},
			},
			ctx,
			retry ? "retry" : "execute",
		);
	}

	async function close(
		input: PreviewHead,
		ctx: CdContext,
	): Promise<Outcome<PreviewResult>> {
		try {
			const head = checkedHead(input);
			if (!head) return denied();
			const approval = await approved(head, "retire-preview", ctx);
			if (!approval) return denied();
			const { step, releaseId, review } = approval;
			const id = previewKey(tenant, head);
			const lease = await journal.change(id, ctx, (prior) => {
				if (
					!prior ||
					prior.targetId !== step.targetId ||
					prior.memberKey !== step.memberKey ||
					prior.releaseId !== releaseId ||
					prior.configDigest !== step.configDigest
				)
					return undefined;
				return prior.state === "closed" || prior.state === "closing"
					? prior
					: { ...prior, state: "closing" };
			});
			if (!lease) return denied();
			if (lease.state === "closed") return { ok: true, value: lease };
			let proof = observed(lease, await host.inspect(lease, ctx), review);
			if (!lease.existingId && proof.status === "absent") {
				const allocation = await operationsFor(lease, approval).read(
					lease.createOperationId,
					ctx,
				);
				if (
					allocation.ok &&
					allocation.value.status === "running" &&
					allocation.value.fence >= approval.controller.fence
				)
					return { ok: true, value: lease };
			}
			if (proof.owned.length && proof.status !== "pending") {
				const current = await journal.change(id, ctx, (p) =>
					p?.state === "closing" ? { ...p, owned: proof.owned } : p,
				);
				if (!current) return unavailable();
				if (current.state !== "closed") await perform(current, approval, ctx);
				proof = observed(lease, await host.inspect(lease, ctx), review);
			}
			const next = await journal.change(id, ctx, (p) =>
				p?.state === "closing"
					? {
							...p,
							owned: proof.owned,
							state:
								proof.status === "pending" || proof.owned.length
									? "closing"
									: "closed",
						}
					: p,
			);
			return next ? { ok: true, value: next } : unavailable();
		} catch {
			return unavailable();
		}
	}
	async function open(
		input: PreviewHead,
		ctx: CdContext,
	): Promise<Outcome<PreviewResult>> {
		try {
			const head = checkedHead(input);
			if (!head) return denied();
			const approval = await approved(head, "preview", ctx);
			if (!approval) return denied();
			const { step, releaseId, review } = approval;
			const { plan, settings } = review;
			const id = previewKey(tenant, head);
			const campId = previewCampIdFor(tenant, head.sourceCampId, id);
			const expiresAt = ctx.now() + settings.ttlMs;
			if (!Number.isFinite(new Date(expiresAt).getTime())) return denied();
			let overBudget = false;
			const lease = await journal.change(id, ctx, (prior, all) => {
				if (prior)
					return prior.planDigest === plan.planDigest &&
						prior.configDigest === step.configDigest &&
						prior.targetId === step.targetId &&
						prior.memberKey === step.memberKey &&
						prior.releaseId === releaseId &&
						prior.expiresAt > ctx.now() &&
						(prior.state === "opening" || prior.state === "ready")
						? prior
						: undefined;
				const siblings = all.filter((p) => samePullRequest(p, head));
				if (
					siblings.some(
						(p) =>
							p.generation >= plan.generation ||
							(p.cycle ?? 0) > (head.cycle ?? 0) ||
							(p.revision === head.revision && p.state !== "closed"),
					) ||
					all.some((p) => p.campId === campId)
				)
					return undefined;
				const active = all.filter((p) => p.state !== "closed");
				const projected = active.reduce(
					(sum, p) => sum + p.budgetMinor,
					step.costMinor,
				);
				if (
					active.length >= review.maxActive ||
					active.some((p) => p.currency !== plan.currency) ||
					!Number.isSafeInteger(projected) ||
					projected > review.quotaMinor
				) {
					overBudget = true;
					return undefined;
				}
				const previous = siblings.find((p) => p.state === "ready");
				return {
					...head,
					id,
					campId,
					generation: plan.generation,
					planDigest: plan.planDigest,
					createOperationId: releaseOperationId(approval.request),
					targetId: step.targetId,
					releaseId,
					memberKey: step.memberKey,
					configDigest: step.configDigest,
					settingsDigest: settings.settingsDigest,
					existingId: settings.existingId ?? "",
					freightId: settings.freightId ?? "",
					expiresAt,
					ttlMs: settings.ttlMs,
					currency: plan.currency,
					budgetMinor: step.costMinor,
					state: "opening",
					owned: [],
					diff: {
						previousRevision: previous?.revision ?? "",
						settingsChanged:
							previous?.settingsDigest !== settings.settingsDigest,
						secretCount: settings.secrets.length,
					},
				};
			});
			if (!lease)
				return overBudget
					? refuse(
							"BUDGET_EXCEEDED",
							"Preview quota would be exceeded",
							"Close idle previews or approve a larger budget",
						)
					: denied();
			if (!lease.existingId && lease.state === "opening") {
				const sent = await perform(lease, approval, ctx);
				if (!sent.ok && (await find(id))?.state !== "ready") return sent;
			}
			const proof = observed(lease, await host.inspect(lease, ctx), review);
			const current = await journal.change(id, ctx, (p, all) => {
				if (!p || p.state === "closed" || p.state === "closing")
					return undefined;
				if (
					p.expiresAt <= ctx.now() ||
					all.some(
						(row) =>
							row.state === "ready" &&
							row.generation > p.generation &&
							samePullRequest(row, p),
					) ||
					proof.status === "failed" ||
					(p.existingId && proof.status === "absent")
				)
					return { ...p, state: "closing", owned: proof.owned };
				if (proof.status !== "ready")
					return p.state === "ready"
						? undefined
						: digestOf(p.owned) === digestOf(proof.owned)
							? p
							: { ...p, owned: proof.owned };
				return p.state === "ready"
					? p
					: { ...p, state: "ready", owned: proof.owned };
			});
			if (!current) return unavailable();
			if (current.state !== "ready") return { ok: true, value: current };
			for (const old of (await journal.read()).leases.values()) {
				if (
					old.generation < current.generation &&
					old.state !== "closed" &&
					samePullRequest(old, current)
				)
					await close(scopeOf(old), ctx);
			}
			const latest = await find(id);
			if (
				latest?.state !== "ready" ||
				latest.expiresAt <= ctx.now() ||
				!(await host.dispatch(
					{ ...approval.authorization, action: "execute" },
					ctx,
				))
			)
				return denied();
			return { ok: true, value: { ...latest, url: address(latest, review) } };
		} catch {
			return unavailable();
		}
	}

	async function sweep(ctx: CdContext) {
		if (ctx.tenant !== tenant || !tenant || ctx.signal?.aborted) return [];
		const all = [...(await journal.read()).leases.values()];
		const reports: PreviewResult[] = [];
		for (const lease of all) {
			if (lease.state === "closed") continue;
			const retiring =
				lease.state === "closing" ||
				lease.expiresAt <= ctx.now() ||
				all.some(
					(p) =>
						p.state === "ready" &&
						p.generation > lease.generation &&
						samePullRequest(p, lease),
				);
			if (!retiring && lease.state === "ready") continue;
			const result = await (retiring ? close : open)(scopeOf(lease), ctx);
			reports.push(
				result.ok ? result.value : ((await find(lease.id)) ?? lease),
			);
		}
		return reports;
	}
	async function list() {
		return [...(await journal.read()).leases.values()].filter(
			(p) => p.state !== "closed",
		);
	}
	return { open, close, sweep, list };
}
