import type {
	DurableEventStore,
	EventEnvelope,
	EventPosition,
	JsonObject,
} from "@hobo/core";
import { PromotionRecordSchema, SetOrigin } from "../_generated/cd_pb.js";
import {
	checkAuthorityObserved,
	checkEntry,
	checkTrafficRestored,
} from "../_generated/cue/releasetrail/parse.js";
import type {
	AuthorityObserved,
	Entry,
	TrafficRestored,
} from "../_generated/cue/releasetrail/types.js";
import { parseDigest, sha256Digest } from "../artifacts/digest.js";
import { CD_EVENTS, CD_STREAMS } from "../events.js";
import { decode } from "../freight/journal.js";
import {
	isJsonNumber,
	isJsonObject,
	isJsonString,
	objectAt,
	stringAt,
} from "../freight/json.js";
import type { CdContext } from "../ports.js";
import {
	DRIVER_ONLY_PREFIX,
	promotionIdFor,
	rollbackIdFor,
} from "../promotion/ids.js";
import { appendOnce } from "../promotion/journal.js";
import { planIdentity } from "../promotion/release-plan.js";
import {
	handleEffect,
	handleId,
	parseStep,
	SAGA_FACT,
	STEP,
} from "../promotion/state.js";
import { ROLLOUT_LEDGER } from "../rollout/journal.js";
import { type ParsedSet, parseSet } from "../sets/codec.js";
import { safeText } from "./release-label.js";
import type { ReleaseDestination } from "./release-projection.js";
import type { ReleaseReadSubject } from "./release-views.js";
import { RELEASE_MAX_LIMIT, type ReleaseReadRoute } from "./routes.js";

export type ReleaseTrail = Readonly<Entry>;

export function isReleaseTrail<T>(value: T): value is T & ReleaseTrail {
	if (!isJsonObject(value)) return false;
	const entry = checkEntry(value);
	if (!entry.ok || !Number.isFinite(Date.parse(entry.value.at))) return false;
	return Object.values(value).every((v) =>
		Array.isArray(v)
			? v.every((s) => safeText(s))
			: !isJsonString(v) || !!safeText(v),
	);
}

export function isReleaseHistory<T>(page: T) {
	if (!isJsonObject(page)) return false;
	const { trails, releaseId, planId, stepId, targetId } = page;
	if (trails === undefined) return true;
	if (!Array.isArray(trails) || trails.length > RELEASE_MAX_LIMIT) return false;
	let after = 0n;
	for (const item of trails) {
		if (
			!isReleaseTrail(item) ||
			item.releaseId !== releaseId ||
			(planId !== undefined && item.planId !== planId) ||
			(stepId !== undefined && item.stepId !== stepId) ||
			(targetId !== undefined && item.targetId !== targetId) ||
			BigInt(item.position) <= after
		)
			return false;
		after = BigInt(item.position);
	}
	return true;
}
type Route = Pick<
	Entry,
	| "releaseId"
	| "planId"
	| "stepId"
	| "targetId"
	| "memberKey"
	| "freightId"
	| "camp"
	| "station"
	| "junction"
	| "yard"
	| "dependencyIds"
>;
type Journey = {
	route: Route;
	promotionId: string;
	key: string;
	recovery: boolean;
	requested: boolean;
	set?: ParsedSet;
	gate?: string | undefined;
};
type Recorded = { position: string; at: string };
const hash = (items: readonly string[]) =>
	sha256Digest(Buffer.from(JSON.stringify(items)));
const byDestination = (camp: string, freight: string) =>
	JSON.stringify([camp, freight]);

function reason(data: JsonObject) {
	const first = Array.isArray(data.reasons) ? data.reasons[0] : undefined;
	return isJsonObject(first) ? safeText(first.code) : undefined;
}

export function releaseTrailProjection(
	tenant: string,
	scope: Exclude<ReleaseReadRoute, { kind: "releases" }> | "stream",
) {
	const promotions = new Map<string, Journey>();
	const current = new Map<string, Journey>();
	const candidates = new Map<string, ParsedSet>();
	const applied = new Map<string, Journey>();
	const plans = new Map<string, Entry>();
	const rollouts = new Map<string, Journey>();
	const shifts = new Map<string, number>();
	const entries: Entry[] = [];
	let latest: Entry | undefined;
	function accept(
		target: ReleaseDestination,
		planId: string,
		key: string,
		releaseId: string,
		freightId: string,
		operationId: string | undefined,
	) {
		if (
			scope !== "stream" &&
			scope.id !==
				(scope.kind === "release"
					? releaseId
					: scope.kind === "releasePlan"
						? planId
						: operationId)
		)
			return;

		const {
			stepId,
			targetId,
			memberKey,
			campId: camp,
			account: station,
			project: junction,
			resourceId: yard,
			dependencyIds,
		} = target;
		if (
			target.provider !== "yard" ||
			!camp ||
			!station ||
			!junction ||
			!yard ||
			!parseDigest(freightId)
		)
			return;
		const recovery = target.operation === "restore";
		const promotionId = recovery
			? rollbackIdFor(tenant, key)
			: promotionIdFor(tenant, key);
		const journey = {
			route: {
				stepId,
				targetId,
				memberKey,
				camp,
				station,
				junction,
				yard,
				dependencyIds,
				planId,
				releaseId,
				freightId,
			},
			promotionId,
			key,
			recovery,
			requested: false,
		};
		promotions.set(CD_STREAMS.promotion(promotionId), journey);
		if (recovery) current.set(byDestination(camp, freightId), journey);
	}
	function add(
		journey: Journey,
		record: Recorded,
		type: Entry["type"],
		facts: { [K in keyof Entry]?: Entry[K] | undefined } = {},
	) {
		const { route, set, gate } = journey;
		const payload = {
			...route,
			...(gate && { gateDecisionId: gate }),
			...(set && {
				setId: set.setId,
				planHash: set.planHash,
				gateDecisionId: safeText(set.gateDecisionId),
				...(set.predecessorSetId && { predecessorSetId: set.predecessorSetId }),
			}),
			...facts,
			...record,
			type,
		};
		const item = Object.fromEntries(
			Object.entries(payload).filter(([, value]) => value !== undefined),
		);
		if (!isReleaseTrail(item)) return;
		latest = item;
		if (scope !== "stream") {
			entries.push(item);
			if (entries.length > RELEASE_MAX_LIMIT) entries.shift();
		}
		return item;
	}
	function promote(
		journey: Journey,
		type: string,
		data: JsonObject,
		record: Recorded,
	) {
		const { promotionId, route } = journey;
		const { camp, freightId } = route;
		const scope = byDestination(camp, freightId);
		if (type === SAGA_FACT.stepEmitted && journey.requested) {
			const step = parseStep(promotionId, data);
			if (step?.campId !== camp) return;
			if (step.step === STEP.gated) {
				journey.gate = safeText(handleId(step.handle));
				add(journey, record, "gate.decided", {
					reason: safeText(handleEffect(step.handle)),
				});
			} else if (
				step.step === STEP.approvalRequested ||
				step.step === STEP.approved ||
				step.step === STEP.approvalDenied ||
				step.step === STEP.awaitingWindow
			) {
				add(journey, record, "gate.decided", { reason: step.step });
			} else if (step.step === STEP.applied) {
				const set = candidates.get(scope);
				if (set?.setId !== step.handle || journey.set) return;
				journey.set = set;
				applied.set(set.setId, journey);
			}
			return;
		}
		const p = decode(PromotionRecordSchema, data);
		if (
			!p ||
			p.promotionId !== promotionId ||
			p.freightId !== freightId ||
			p.targetCampIds.length !== 1 ||
			p.targetCampIds[0] !== camp
		)
			return;
		if (journey.recovery) {
			const set = candidates.get(scope);
			if (
				type !== CD_EVENTS.EnvPromoteRolledBack ||
				p.idempotencyKey !== journey.key ||
				!set ||
				set.origin !== SetOrigin.ROLLBACK ||
				p.gateDecisionId !== set.gateDecisionId ||
				journey.set
			)
				return;
			journey.set = set;
			applied.set(set.setId, journey);
			add(journey, record, "recovery.applied");
		} else if (
			type === CD_EVENTS.EnvPromoteRequested &&
			p.idempotencyKey === DRIVER_ONLY_PREFIX + journey.key &&
			!journey.requested
		) {
			current.set(scope, journey);
			journey.requested = true;
			add(journey, record, "promotion.requested");
		} else if (journey.requested) {
			if (type === CD_EVENTS.EnvPromoteRejected)
				add(journey, record, "promotion.failed", { reason: reason(data) });
			if (type === CD_EVENTS.EnvPromoteSuperseded)
				add(journey, record, "promotion.superseded");
			if (type === CD_EVENTS.EnvPromoted)
				add(journey, record, "promotion.promoted");
		}
	}
	function trail(event: EventEnvelope, data: JsonObject, record: Recorded) {
		const details = objectAt(data, "data");
		const setId = stringAt(details, "setId");
		const journey = setId ? applied.get(setId) : undefined;
		const set = journey?.set;
		if (!journey || !set || !details || !setId) return;
		const resource = stringAt(details, "resource") ?? "application";
		const stream =
			"cd-yard-trail:" +
			hash(
				resource === "application"
					? [tenant, setId]
					: [tenant, setId, resource],
			);
		const trailHash = stringAt(details, "trailHash");
		if (
			event.streamId !== stream ||
			data.tenant !== tenant ||
			data.type !== event.type ||
			data.seq !== event.seq ||
			details.planHash !== set.planHash ||
			details.gateDecisionId !== set.gateDecisionId ||
			!trailHash ||
			!parseDigest(trailHash)
		)
			return;
		if (
			event.seq === 1 &&
			event.type === "trail.Planned" &&
			!plans.has(stream)
		) {
			const to = objectAt(details, "to");
			const from = objectAt(details, "from");
			const { camp, station, junction, yard, freightId } = journey.route;
			if (
				!to ||
				to.camp !== camp ||
				to.station !== station ||
				to.junction !== junction ||
				to.yard !== yard ||
				to.freight !== freightId ||
				(to.resource ?? "application") !== resource
			)
				return;
			const artifactDigest = stringAt(to, "artifactDigest");
			if (!artifactDigest || !parseDigest(artifactDigest)) return;
			const item = add(journey, record, "trail.Planned", {
				service: safeText(resource),
				trailHash,
				artifactDigest,
				provider: safeText(to.provider),
				productId: safeText(to.productId),
				binding: isJsonString(to.binding)
					? sha256Digest(Buffer.from(to.binding))
					: undefined,
				sourceCamp: safeText(from?.camp),
				sourceYard: safeText(from?.yard),
				sourceSetId: safeText(from?.setId),
				dependsOn: Array.isArray(details.dependsOn)
					? details.dependsOn.flatMap((dep) => safeText(dep) ?? [])
					: undefined,
			});
			if (item) plans.set(stream, item);
		} else if (event.seq === 2 && event.type === "trail.Validated") {
			const item = plans.get(stream);
			const physicalIdHash = stringAt(details, "physicalIdHash");
			if (
				!item ||
				item.trailHash !== trailHash ||
				item.artifactDigest !== details.artifactDigest ||
				!physicalIdHash ||
				!parseDigest(physicalIdHash)
			)
				return;
			add(journey, record, "trail.Validated", { ...item, physicalIdHash });
			plans.delete(stream);
		}
	}
	function collect(
		event: EventEnvelope,
		data: JsonObject,
		position: EventPosition,
	) {
		const { streamId, type } = event;
		if (!promotions.size || event.tenant !== tenant || event.v !== 1) return;
		const record = { position: String(position), at: event.ts };
		const journey = promotions.get(streamId);
		if (journey) return promote(journey, type, data, record);
		if (type === CD_EVENTS.SetCreated) {
			const camp = stringAt(data, "campId");
			const freight = stringAt(data, "freightId");
			if (
				!camp ||
				!freight ||
				streamId !== CD_STREAMS.campSpec(camp) ||
				data.tenant !== tenant ||
				!current.has(byDestination(camp, freight))
			)
				return;
			try {
				candidates.set(byDestination(camp, freight), parseSet(data));
			} catch {
				return;
			}
		} else if (streamId.startsWith("cd-yard-trail:")) {
			trail(event, data, record);
		} else if (
			type === CD_EVENTS.Converged ||
			type === CD_EVENTS.ReconcileBlocked
		) {
			const observation = objectAt(data, "observation");
			const j = applied.get(stringAt(observation, "setId") ?? "");
			if (
				!j ||
				!observation ||
				observation.campId !== j.route.camp ||
				streamId !== CD_STREAMS.campStatus(j.route.camp)
			)
				return;
			add(j, record, type, { reason: reason(observation) });
		} else if (type === CD_EVENTS.RolloutLowered) {
			const plan = objectAt(data, "plan");
			const id = stringAt(plan, "rolloutId");
			const p = promotions.get(
				CD_STREAMS.promotion(stringAt(plan, "promotionId") ?? ""),
			);
			if (
				!id ||
				!p?.requested ||
				p.route.freightId !== data.freightId ||
				streamId !== ROLLOUT_LEDGER.stream(id) ||
				!Array.isArray(plan?.targetCampIds) ||
				!plan.targetCampIds.includes(p.route.camp)
			)
				return;
			rollouts.set(streamId, p);
		} else if (
			type === ROLLOUT_LEDGER.shiftRequested ||
			type === ROLLOUT_LEDGER.trafficObserved
		) {
			const p = rollouts.get(streamId);
			const id = stringAt(data, "planId");
			if (!p?.set || p.route.camp !== data.campId || !id) return;
			const key = JSON.stringify([streamId, id]);
			if (
				type === ROLLOUT_LEDGER.shiftRequested &&
				isJsonNumber(data.percent)
			) {
				if (add(p, record, "traffic.requested", { percent: data.percent }))
					shifts.set(key, data.percent);
			} else if (type === ROLLOUT_LEDGER.trafficObserved && shifts.has(key)) {
				add(p, record, "traffic.observed", { percent: shifts.get(key) });
				shifts.delete(key);
			}
		} else if (
			type === "cd.YardAuthorityObserved" ||
			type === "cd.YardTrafficRestored"
		) {
			if (event.seq !== 1 || streamId !== observationStream(tenant, type, data))
				return;
			if (type === "cd.YardTrafficRestored") {
				const saved = checkTrafficRestored(data);
				if (!saved.ok) return;
				const { setId, camp, freightId } = saved.value;
				const j = applied.get(setId);
				if (
					j?.recovery &&
					j.route.camp === camp &&
					j.route.freightId === freightId
				)
					add(j, record, "traffic.restored", { percent: 100 });
			} else {
				const saved = checkAuthorityObserved(data);
				if (!saved.ok) return;
				const {
					promotionId,
					camp,
					freightId,
					state,
					authority,
					migration,
					generation,
				} = saved.value;
				const j = promotions.get(CD_STREAMS.promotion(promotionId));
				if (
					j?.requested &&
					!j.recovery &&
					j.route.camp === camp &&
					j.route.freightId === freightId
				)
					add(j, record, state, { authority, migration, generation });
			}
		}
	}
	function history(subject: ReleaseReadSubject, step?: string) {
		return entries
			.filter(
				(e) =>
					e.releaseId === subject.releaseId &&
					(!subject.planId || subject.planId === e.planId) &&
					(!step || step === e.stepId),
			)
			.map((e) => ({ ...e }));
	}
	return {
		accept,
		history,
		observe(event: EventEnvelope, data: JsonObject, position: EventPosition) {
			collect(event, data, position);
			if (latest?.position === String(position)) return latest;
		},
	};
}

function observationStream(tenant: string, type: string, data: JsonObject) {
	return `cd-yard-observation:${planIdentity([tenant, type, data])}`;
}
export async function recordYardObservation(
	store: DurableEventStore,
	ctx: CdContext,
	observation: TrafficRestored | AuthorityObserved,
) {
	const type =
		"setId" in observation
			? "cd.YardTrafficRestored"
			: "cd.YardAuthorityObserved";
	const observed =
		type === "cd.YardTrafficRestored"
			? checkTrafficRestored(observation)
			: checkAuthorityObserved(observation);
	if (
		!observed.ok ||
		!safeText(observed.value.camp) ||
		("promotionId" in observed.value && !safeText(observed.value.promotionId))
	)
		throw new Error("Invalid Yard observation.");
	const data = { ...observed.value };
	const streamId = observationStream(ctx.tenant, type, data);
	const saved = await appendOnce({
		store,
		tenant: ctx.tenant,
		actor: ctx.principal,
		type,
		data,
		streamId,
		idempotencyKey: streamId,
	});
	if (
		saved?.seq !== 1 ||
		saved.tenant !== ctx.tenant ||
		saved.streamId !== streamId ||
		saved.type !== type ||
		!isJsonObject(saved.data) ||
		observationStream(ctx.tenant, type, saved.data) !== streamId
	)
		throw new Error("Could not verify the Yard observation receipt.");
}
