import { createHmac, type KeyObject, timingSafeEqual } from "node:crypto";
import type { DurableEventStore, EventPosition } from "@hobo/core";
import { parseDigest } from "../artifacts/digest.js";
import type { UpgradeCheckpoint } from "../compose/release-upgrade.js";
import type { CdContext, Digest, FeedRequest, Outcome } from "../ports.js";
import type { InstallationView } from "../verification/installation-projection.js";
import type { ReleaseHealthDecision } from "../verification/release-health.js";
import { serviceRefusal } from "./errors.js";
import { safeText } from "./release-label.js";
import {
	type ReleaseDestination,
	releaseProjection,
} from "./release-projection.js";
import { RELEASE_MAX_LIMIT, type ReleaseReadRoute } from "./routes.js";
import type { WireValue } from "./wire.js";

const ACTIONS = [
	"inspect-source",
	"adopt",
	"propose",
	"approve",
	"reject",
	"execute",
	"pause",
	"resume",
	"retry",
	"recover",
	"resolve-uncertain",
] as const;
const REASONS = [
	"BUILD_REQUIRED",
	"SOURCE_PENDING",
	"INTEGRITY_MISMATCH",
	"UNTRUSTED_PUBLISHER",
	"WRONG_TARGET",
	"INCOMPATIBLE",
	"APPROVAL_REQUIRED",
	"SELF_APPROVAL",
	"STALE_PLAN",
	"CONFLICT",
	"UNKNOWN_OUTCOME",
	"INSUFFICIENT_EVIDENCE",
	"RECOVERY_UNAVAILABLE",
	"window-closed",
	"REVOKED",
];
export type ReleaseReader = Readonly<{
	ctx: CdContext;
	apps: readonly string[];
}>;
export type ReleaseReadSubject = Readonly<{
	app: string;
	releaseId: string;
	planId: Digest | undefined;
	operationId: Digest | undefined;
}>;
export type ReleaseReadDetails = Readonly<{
	assurance?: "identical-bytes" | "provider-revision";
	health?: ReleaseHealthDecision;
	installations?: InstallationView;
	observed?: Readonly<{
		targetId: Digest;
		revision: string;
		currentVersion: string;
		previousVersion: string;
		observedAt: number;
		exposure: Readonly<{
			unit: "requests" | "assignments" | "devices" | "users" | "unknown";
			numerator: number;
			denominator: number;
		}>;
	}>;
	pendingApprovals?: number;
	reasons?: readonly string[];
	nextActions?: readonly (typeof ACTIONS)[number][];
}>;
export interface ReleaseReadAccess {
	readonly cursorKey: KeyObject;
	authenticate(
		request: FeedRequest,
		signal: AbortSignal,
	): Promise<ReleaseReader | undefined>;
	details?(
		subject: ReleaseReadSubject,
		ctx: CdContext,
	): Promise<ReleaseReadDetails | undefined>;
	checkpoint?(ctx: CdContext): Promise<UpgradeCheckpoint | undefined>;
	compactedThrough?(tenant: string): Promise<EventPosition | undefined>;
}
type Journal = Pick<DurableEventStore, "readAll">;
const missing = () =>
	serviceRefusal("not-found", "No visible record for this identifier.", "id");
const invalidCursor = () =>
	serviceRefusal(
		"query-invalid",
		"Invalid or expired release cursor.",
		"cursor",
	);
const unauthenticated = () =>
	serviceRefusal(
		"unauthenticated",
		"An authenticated release reader is required.",
		"releases",
	);

export async function releaseReader(
	access: ReleaseReadAccess | undefined,
	request: FeedRequest,
	tenant: string,
	signal: AbortSignal,
): Promise<Outcome<ReleaseReader>> {
	const session = await access?.authenticate(request, signal);
	if (
		!session?.ctx.principal.id ||
		!tenant ||
		session.ctx.tenant !== tenant ||
		!session.apps.length
	)
		return unauthenticated();
	return {
		ok: true,
		value: {
			ctx: { ...session.ctx, signal },
			apps: [...new Set(session.apps)].sort(),
		},
	};
}

async function* journalPages(store: Journal, tenant: string) {
	let after: EventPosition | undefined;
	while (true) {
		let count = 0;
		const query =
			after === undefined
				? { tenant, limit: RELEASE_MAX_LIMIT }
				: { tenant, after, limit: RELEASE_MAX_LIMIT };
		for await (const item of store.readAll(query)) {
			if (after !== undefined && item.position <= after)
				throw new Error("Non-monotonic journal");
			count++;
			after = item.position;
			yield item;
		}
		if (count < RELEASE_MAX_LIMIT) return;
	}
}

function cursorMac(
	key: KeyObject,
	reader: ReleaseReader,
	app: string | undefined,
	value: string,
) {
	if (key.type !== "secret" || (key.symmetricKeySize ?? 0) < 32)
		throw new Error("Missing release cursor signing key");
	return createHmac("sha256", key)
		.update(
			JSON.stringify([
				"cd.releases.v1",
				reader.ctx.tenant,
				reader.ctx.principal,
				reader.apps,
				app,
				value,
			]),
		)
		.digest("base64url");
}
function cursorFields(
	reader: ReleaseReader,
	key: KeyObject,
	route: Extract<ReleaseReadRoute, { kind: "releases" }>,
) {
	const { cursor, app } = route;
	if (!cursor) return { after: undefined, until: undefined };
	const match =
		/^([1-9][0-9]{0,19})\.(sha256:[0-9a-f]{64})\.([A-Za-z0-9_-]{43})$/u.exec(
			cursor,
		);
	if (!match) return;
	const [, until, after, signature] = match;
	if (
		!until ||
		!after ||
		!signature ||
		!timingSafeEqual(
			Buffer.from(signature),
			Buffer.from(cursorMac(key, reader, app, `${until}.${after}`)),
		)
	)
		return;
	return { after, until: BigInt(until) };
}
function safeCounts(n: number, d: number) {
	return (
		Number.isSafeInteger(n) &&
		Number.isSafeInteger(d) &&
		d > 0 &&
		n >= 0 &&
		n <= d
	);
}

function observedDetails(
	details: ReleaseReadDetails | undefined,
	subject: ReleaseReadSubject,
	reader: ReleaseReader,
	targets: readonly ReleaseDestination[],
	uncertain: boolean,
) {
	const actions = ACTIONS.filter(
		(action) =>
			details?.nextActions?.includes(action) &&
			(!uncertain || action === "resolve-uncertain"),
	);
	const reasons = REASONS.filter(
		(code) =>
			details?.reasons?.includes(code) ||
			(uncertain && code === "UNKNOWN_OUTCOME"),
	);
	const approvals = details?.pendingApprovals;
	const observed = details?.observed;
	const target =
		observed &&
		targets.some((t) => t.targetId === observed.targetId) &&
		Number.isSafeInteger(observed.observedAt) &&
		observed.observedAt <= reader.ctx.now()
			? observed
			: undefined;
	const counts = target?.exposure;
	const health = details?.health;
	const latest = health?.latest;
	const bound =
		latest &&
		latest.tenant === reader.ctx.tenant &&
		targets.some(
			(t) =>
				t.stepId === latest.stepId &&
				t.targetId === latest.targetId &&
				t.revision === latest.revision,
		) &&
		target?.targetId === latest.targetId &&
		latest.revision === target.revision &&
		latest.observedAt <= reader.ctx.now();
	const installations = details?.installations;
	const metrics = installations?.metrics;
	const installationEvidence =
		installations &&
		metrics &&
		installations.tenant === reader.ctx.tenant &&
		installations.window.releaseId === subject.releaseId &&
		installations.window.app === subject.app &&
		targets.some(
			(t) =>
				t.targetId === installations.window.targetId &&
				t.stepId === installations.window.stepId &&
				t.memberKey === installations.window.memberKey &&
				t.revision === installations.window.revision,
		) &&
		installations.state === "active"
			? Object.values(metrics).flatMap((m) =>
					m &&
					m.contributors >= 10 &&
					m.revision === installations.window.revision &&
					Date.parse(m.observedAt) <= reader.ctx.now() &&
					safeCounts(m.numerator, m.denominator) &&
					m.consent === "granted"
						? [
								{
									metric: safeText(m.metric),
									unit: safeText(m.unit),
									numerator: m.numerator,
									denominator: m.denominator,
									source: safeText(m.source),
									observedAt: safeText(m.observedAt),
								},
							]
						: [],
				)
			: [];
	return {
		assurance:
			details?.assurance === "identical-bytes" ||
			details?.assurance === "provider-revision"
				? details.assurance
				: "unknown",
		observed: target
			? {
					targetId: target.targetId,
					revision: safeText(target.revision),
					currentVersion: safeText(target.currentVersion),
					previousVersion: safeText(target.previousVersion),
					observedAt: target.observedAt,
					exposure:
						counts && safeCounts(counts.numerator, counts.denominator)
							? {
									unit: safeText(counts.unit),
									numerator: counts.numerator,
									denominator: counts.denominator,
								}
							: undefined,
				}
			: undefined,
		health: bound ? safeText(health?.state) : "unknown",
		installations: installationEvidence,
		pendingApprovals:
			approvals !== undefined &&
			Number.isSafeInteger(approvals) &&
			approvals >= 0
				? approvals
				: undefined,
		reasons,
		nextActions: actions,
	};
}

export async function releaseView(
	store: Journal,
	access: ReleaseReadAccess | undefined,
	route: ReleaseReadRoute,
	request: FeedRequest,
	tenant: string,
	signal: AbortSignal,
): Promise<Outcome<WireValue>> {
	const auth = await releaseReader(access, request, tenant, signal);
	if (!auth.ok || !access) return unauthenticated();
	const reader = auth.value;
	const cursor =
		route.kind === "releases"
			? cursorFields(reader, access.cursorKey, route)
			: undefined;
	if (route.kind === "releases" && !cursor) return invalidCursor();
	const index = releaseProjection(reader, route);
	let watermark = 0n;
	for await (const e of journalPages(store, tenant)) {
		signal.throwIfAborted();
		if (cursor?.until && e.position > cursor.until) break;
		if (e.event.tenant !== tenant) continue;
		watermark = e.position;
		index.apply(e);
	}
	if (route.kind === "releases") {
		const sorted = [...index.releases.values()]
			.filter((item) => !route.app || item.app === route.app)
			.sort(
				(a, b) =>
					Date.parse(b.recordedAt) - Date.parse(a.recordedAt) ||
					(a.releaseId < b.releaseId ? -1 : 1),
			);
		const start = cursor?.after
			? sorted.findIndex((item) => item.releaseId === cursor.after) + 1
			: 0;
		if (cursor?.after && (!start || cursor.until !== watermark))
			return invalidCursor();
		const items = sorted
			.slice(start, start + route.limit)
			.map(({ releaseId, app, version, recordedAt, withdrawn }) => ({
				releaseId,
				app,
				version,
				recordedAt,
				withdrawn,
			}));
		const last = items.at(-1);
		const token =
			last && start + items.length < sorted.length
				? `${watermark}.${last.releaseId}`
				: undefined;
		return {
			ok: true,
			value: {
				v: 1,
				items,
				nextCursor: token
					? `${token}.${cursorMac(access.cursorKey, reader, route.app, token)}`
					: undefined,
			},
		};
	}
	const operation =
		route.kind === "releaseOperation" ? index.operation(route.id) : undefined;
	const plan =
		route.kind === "releasePlan"
			? index.plans.get(route.id)
			: operation
				? index.plans.get(operation.planId)
				: undefined;
	const id = route.kind === "release" ? route.id : plan?.releaseId;
	const record = id ? index.releases.get(id) : undefined;
	if (!record || !id) return missing();
	const { app, version, recordedAt, withdrawn, identity, bindings, timeline } =
		record;
	const subject = {
		app,
		releaseId: id,
		planId: plan?.planId,
		operationId: operation?.operationId,
	};
	const details = await access.details?.(subject, reader.ctx);
	const snapshot = await access.checkpoint?.(reader.ctx);
	const legacy =
		snapshot?.tenant === tenant
			? snapshot.freight.flatMap((f) =>
					f.releaseId === id && f.status === "bound" && parseDigest(f.id)
						? [f.id]
						: [],
				)
			: [];
	const releasePlans = [...index.plans.values()].filter(
		(p) => p.releaseId === id,
	);
	function currentDestinations() {
		const active = releasePlans.filter(
			(candidate) => candidate.review !== "rejected",
		);
		const current = new Map<string, string>();
		for (const candidate of active) {
			for (const { targetId } of candidate.desired)
				current.set(targetId, candidate.planId);
		}
		return active
			.flatMap((candidate) =>
				index
					.destinations(candidate)
					.filter((item) => current.get(item.targetId) === candidate.planId),
			)
			.slice(-RELEASE_MAX_LIMIT);
	}
	const desired = plan
		? index
				.destinations(plan, operation)
				.filter(
					(a) =>
						!operation ||
						(a.targetId === operation.targetId &&
							a.stepId === operation.stepId),
				)
		: currentDestinations();
	const facts = observedDetails(
		operation?.submitted && !operation.evidenceDigest ? undefined : details,
		subject,
		reader,
		desired,
		operation?.state === "uncertain",
	);
	if (desired.some((item) => item.rolloutStatus === "HEALTH_BREACH")) {
		facts.health = "unhealthy";
		facts.nextActions = facts.nextActions.filter(
			(action) =>
				action === "recover" ||
				action === "pause" ||
				action === "resolve-uncertain",
		);
	} else if (
		desired.some(
			(item) => item.rolloutStatus && item.rolloutStatus !== "READY",
		) &&
		facts.health === "healthy"
	) {
		facts.health = "unknown";
	}
	const latest = plan ?? releasePlans.at(-1);
	const review = latest?.review;
	if (review === "proposed") {
		facts.pendingApprovals = 1;
		facts.nextActions = facts.nextActions.filter(
			(action) => action === "approve" || action === "reject",
		);
	} else if (review === "approved" || review === "rejected") {
		facts.pendingApprovals = 0;
		const expected = latest?.desired.every(
			(step) => step.operation === "restore",
		)
			? "recover"
			: "execute";
		facts.nextActions = facts.nextActions.filter(
			(action) => review === "approved" && !withdrawn && action === expected,
		);
		facts.reasons = facts.reasons.filter(
			(reason) => reason !== "APPROVAL_REQUIRED",
		);
	}
	if (
		operation?.failure &&
		REASONS.includes(operation.failure) &&
		!facts.reasons.includes(operation.failure)
	)
		facts.reasons.push(operation.failure);
	const tracked =
		operation?.submitted &&
		desired.some(
			(item) =>
				item.rolloutStatus === "READY" || item.rolloutStatus === "PENDING",
		);
	const decisionReason = withdrawn
		? "REVOKED"
		: review === "rejected"
			? "DENIED"
			: facts.reasons.includes("window-closed")
				? "CONFLICT"
				: (facts.pendingApprovals ?? 0) > 0
					? "APPROVAL_REQUIRED"
					: facts.health !== "healthy" && facts.reasons.length === 0 && !tracked
						? "INSUFFICIENT_EVIDENCE"
						: undefined;
	facts.reasons = facts.reasons.filter((reason) => reason !== "window-closed");
	if (decisionReason !== undefined && !facts.reasons.includes(decisionReason))
		facts.reasons.push(decisionReason);
	const trails = index.trails?.history(subject, operation?.stepId);
	const summary = {
		trails: trails?.length ? trails : undefined,
		v: 1,
		...subject,
		version,
		recordedAt,
		withdrawn,
		identity,
		bindings,
		legacy,
		desired,
		...facts,
		timeline: timeline.slice(-RELEASE_MAX_LIMIT),
	};
	if (operation)
		return {
			ok: true,
			value: {
				...summary,
				state: operation.state,
				stateVersion: operation.seq,
				at: operation.at,
				action: operation.action,
				stepId: operation.stepId,
				targetId: operation.targetId,
				evidenceDigest: operation.evidenceDigest,
			},
		};
	if (plan)
		return {
			ok: true,
			value: {
				...summary,
				generation: plan.generation,
				expiresAt: plan.expiresAt,
			},
		};
	return { ok: true, value: summary };
}

export async function releaseStreamAccess(
	store: Journal,
	access: ReleaseReadAccess | undefined,
	request: FeedRequest,
	tenant: string,
	signal: AbortSignal,
	after: EventPosition | undefined,
	types: ReadonlySet<string> | undefined,
): Promise<Outcome<import("./stream.js").ReleaseStream>> {
	const auth = await releaseReader(access, request, tenant, signal);
	if (!auth.ok || !access) return unauthenticated();
	const projection = releaseProjection(auth.value, "stream");
	const compacted = async (position: EventPosition | undefined) => {
		if (position === undefined) return false;
		const through = await access.compactedThrough?.(tenant);
		return through !== undefined && through >= position;
	};
	const session = { project: projection.apply, compacted };
	if (after && !(await compacted(after))) {
		let valid = false;
		for await (const e of journalPages(store, tenant)) {
			signal.throwIfAborted();
			if (e.position > after) break;
			const item = projection.apply(e);
			if (e.position === after && item && (!types || types.has(item.type)))
				valid = true;
		}
		if (!valid)
			return serviceRefusal(
				"last-event-id-invalid",
				"Invalid position in this release scope.",
				"stream",
			);
	}
	return { ok: true, value: session };
}
