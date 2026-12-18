import { isDeepStrictEqual } from "node:util";
import { create } from "@bufbuild/protobuf";
import {
	type CampId,
	CampManagement,
	CD_STREAMS,
	type CdContext,
	ReasonRecordSchema,
	ReconcileStatus,
	type RolloutId,
	SetOrigin,
	type SetRecord,
	type TrafficShifter,
	type VerifyPort,
} from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import {
	type CdComposeScope,
	unconfiguredTraffic,
} from "@hobo/cd-core/compose";
import { foldPromotion, STEP } from "@hobo/cd-core/promotion";
import {
	asCamp,
	type CampRoutingContext,
	createCutoverTrafficShifter,
	cutoverPlanId,
	foldRollout,
	ROLLOUT_LEDGER,
	type RolloutLedgerState,
	stagePlanId,
	stageRoutingPlan,
	stageShare,
	TRAFFIC_LADDER,
} from "@hobo/cd-core/rollout";
import { recordYardObservation } from "@hobo/cd-core/service";
import {
	parseApplyResult,
	parseRoutingPlan,
	type RoutingPlanId,
} from "@hobo/core";
import {
	isProviderYard,
	type ProviderYard,
} from "@hobo-labs/platform-sdk/orchestration";
import { z } from "zod";
import type { YardRoute } from "./cd-yard-routes.js";
import { readYardTrail } from "./cd-yard-trail.js";
import { cloneAsJson, isJsonObject, isJsonString } from "./json.js";

type RoutingScope = Pick<CdComposeScope, "base" | "desired" | "topology">;
export const YARD_SERVING_SUITE = "hobo:yard-serving";
type Revision = Readonly<{
	setId: string;
	freight: string;
	service: string;
	resource: string;
	productId: string;
	physicalIdHash: string;
	artifactDigest: string;
}>;
type RouteReader = (
	input: Readonly<{
		campId: CampId;
		station: string;
		junction: string;
		stable: Revision;
		candidate: Revision;
	}>,
) => Promise<CampRoutingContext>;

export const yardTrafficSchema = z
	.strictObject({
		yard: z.custom<ProviderYard>(isProviderYard),
		id: z.string().min(1),
		provider: z.string().min(1),
		resource: z.string().min(1),
		offerings: z
			.array(z.string().refine((id) => TRAFFIC_LADDER.includes(id)))
			.min(1)
			.refine((ids) => new Set(ids).size === ids.length)
			.readonly(),
		routing: z.custom<RouteReader>((value) => value instanceof Function),
	})
	.readonly();

export type YardTraffic = z.infer<typeof yardTrafficSchema>;

export function yardTrafficPin(traffic: YardTraffic) {
	const { id, provider, resource, offerings } = traffic;
	return { id, provider, resource, offerings: [...offerings].sort() };
}

function digest(id: string) {
	return sha256Digest(Buffer.from(id));
}

function isRollout(id: string): id is RolloutId {
	return /^rollout-[a-f0-9]{32}$/u.test(id);
}

function rollbackId(setId: string) {
	const id = `rollout-${digest(setId).slice(7, 39)}`;
	if (!isRollout(id)) throw new Error("Invalid rollback Set.");
	return id;
}

async function ledger(scope: RoutingScope, stream: string) {
	const events = [];
	for await (const event of scope.base.store.read(stream)) {
		if (event.tenant !== scope.base.tenant || event.streamId !== stream)
			throw new Error("Foreign Yard rollout journal.");
		events.push(event);
	}
	return events;
}

function ownedRoutes(rollout: RolloutLedgerState, camp: CampId) {
	const { rolloutId } = rollout;
	const observed = rollout.observedExposure.get(camp) ?? 0;
	const routes = new Map<string, number>();
	if (observed > 0)
		routes.set(cutoverPlanId(stagePlanId(rolloutId, camp, observed)), observed);
	const last = [...rollout.stages.values()]
		.reverse()
		.map((s) => s.shift)
		.find((s) => s && s.planId === stagePlanId(rolloutId, camp, s.percent));
	if (last) {
		routes.set(cutoverPlanId(last.planId), last.percent);
		routes.set(`${last.planId}:p0`, observed);
	}
	return routes;
}

async function routeOwner(
	scope: RoutingScope,
	camp: CampId,
	set: SetRecord,
	planId: RoutingPlanId,
) {
	const id = planId.split(":")[0] ?? "";
	if (!isRollout(id)) throw new Error("Unknown Station route owner.");
	const rollout = foldRollout(
		id,
		await ledger(scope, ROLLOUT_LEDGER.stream(id)),
	);
	if (
		!rollout ||
		rollout.refused ||
		rollout.startedAtMs === undefined ||
		rollout.freightId !== set.freightId ||
		!rollout.plan.targetCampIds.includes(camp)
	)
		throw new Error("The Station route belongs to another rollout.");
	const { promotionId } = rollout.plan;
	const events = await ledger(scope, CD_STREAMS.promotion(promotionId));
	const progress = foldPromotion(promotionId, events)?.camps.get(camp);
	if (progress?.steps.get(STEP.applied)?.handle !== set.setId)
		throw new Error("The Station route belongs to another Set.");
	return { rollout, progress, promotionSeq: events.at(-1)?.seq };
}

async function rollbackSource(
	scope: RoutingScope,
	camp: CampId,
	set: SetRecord,
	planId: RoutingPlanId,
) {
	if (
		set.origin === SetOrigin.ROLLBACK &&
		planId === cutoverPlanId(stagePlanId(rollbackId(set.setId), camp, 0))
	)
		return { share: 100 };
	const { rollout, promotionSeq } = await routeOwner(scope, camp, set, planId);
	const share = ownedRoutes(rollout, camp).get(planId);
	return { share, rolloutSeq: rollout.seq, promotionSeq };
}

async function requestedStage(
	scope: RoutingScope,
	camp: CampId,
	planId: RoutingPlanId,
	set: SetRecord,
	observe: boolean,
) {
	const { rollout, progress, promotionSeq } = await routeOwner(
		scope,
		camp,
		set,
		planId,
	);
	const id = rollout.rolloutId;
	const shift = rollout.rollback
		? rollout.rollback.zero.get(camp)
		: [...rollout.stages.values()].find(
				(entry) => !entry.advanced && entry.shift?.planId === planId,
			)?.shift;
	if (
		!shift ||
		shift.planId !== planId ||
		shift.observed ||
		rollout.finished ||
		progress.terminal ||
		planId !== stagePlanId(id, camp, shift.percent) ||
		(observe
			? shift.acknowledged?.planId !== planId ||
				shift.acknowledged.realized !== "full"
			: shift.acknowledged !== undefined)
	)
		throw new Error("Yard rollout no longer owns this stage.");
	const expected = observe
		? shift.percent
		: (rollout.observedExposure.get(camp) ?? 0);
	return {
		planId,
		rolloutSeq: rollout.seq,
		promotionSeq,
		routes: ownedRoutes(rollout, camp),
		percent: shift.percent,
		expected,
		activeId: cutoverPlanId(stagePlanId(id, camp, expected)),
	};
}

function routeScope(context: CampRoutingContext) {
	const { topology, policyDecision, precondition } = context;
	const { decidedAt: _at, ...audit } = policyDecision.audit;
	return cloneAsJson({
		provider: context.port.provider,
		offerings: [...context.offerings].sort(),
		stable: context.stableBackendId,
		candidate: context.candidateBackendId,
		topology: {
			...topology,
			backends: topology.backends.map(
				({ healthy: _healthy, weight: _weight, ...backend }) => backend,
			),
		},
		policy: {
			engine: policyDecision.engineId,
			effect: policyDecision.effect,
			audit,
			obligations: policyDecision.obligations,
		},
		validation: precondition.validation,
		mechanism: precondition.mechanism,
		previousTtl: precondition.ttl?.previousTtlSeconds,
		loweredTtl: precondition.ttl?.loweredTtlSeconds,
	});
}

function effectivePlan(context: CampRoutingContext) {
	const plan = parseRoutingPlan(cloneAsJson(context.incumbentPlan));
	const [rule] = plan.intent.rules;
	if (
		plan.intent.rules.length !== 1 ||
		!rule ||
		rule.match ||
		(plan.backends.length > 1 && rule.weightStrategy !== "static") ||
		rule.backends.length !== plan.backends.length ||
		plan.backends.some(
			(b) =>
				b.service !== context.topology.service ||
				!context.topology.backends.some(
					(live) => live.id === b.id && live.endpoint === b.endpoint,
				),
		)
	)
		throw new Error("Station rules do not route to the verified backends.");
	return plan;
}

async function revision(
	scope: RoutingScope,
	route: YardRoute,
	traffic: YardTraffic,
	set: SetRecord,
	station: string,
): Promise<Revision> {
	const resource = traffic.resource;
	const resolved = await scope.desired.resolved(set);
	const rows = resolved.plan.resources.filter((r) => r.name === resource);
	const pin = rows[0]?.realizationParameters?.yardBinding;
	const [, receipt] = await readYardTrail(scope.base, set, resource);
	if (
		rows.length !== 1 ||
		!isJsonObject(pin) ||
		!isJsonString(pin.service) ||
		!isJsonString(pin.productId) ||
		!isJsonObject(receipt?.data) ||
		!isJsonString(receipt.data.physicalIdHash) ||
		!isJsonString(receipt.data.artifactDigest) ||
		set.tenant !== scope.base.tenant ||
		resolved.campId !== set.campId ||
		resolved.tenant !== set.tenant ||
		resolved.planHash !== set.planHash ||
		pin.freight !== set.freightId ||
		pin.station !== station ||
		pin.junction !== route.junction ||
		pin.yard !== route.yard.name ||
		pin.provider !== route.yard.providerId ||
		pin.productId !== rows[0]?.productId ||
		pin.artifactDigest !== receipt.data.artifactDigest ||
		!isDeepStrictEqual(pin.traffic, yardTrafficPin(traffic))
	)
		throw new Error("Missing verified Yard routing target.");
	return Object.freeze({
		resource,
		service: pin.service,
		productId: pin.productId,
		freight: set.freightId,
		setId: set.setId,
		artifactDigest: receipt.data.artifactDigest,
		physicalIdHash: receipt.data.physicalIdHash,
	});
}

async function cutover(
	scope: RoutingScope,
	route: YardRoute,
	campId: CampId,
	set: SetRecord,
	restore: boolean,
	percent: number,
	stage?: Awaited<ReturnType<typeof requestedStage>>,
	authorize?: () => Promise<void>,
) {
	const traffic = route.traffic;
	const camp = await scope.topology.camp(campId);
	const previous = (await scope.desired.history(campId, 2)).find(
		(record) => record.setId === set.predecessorSetId,
	);
	if (
		!traffic ||
		!camp ||
		!previous ||
		previous.campId !== campId ||
		set.campId !== campId ||
		traffic.yard !== route.yard ||
		camp.yardId !== traffic.yard.name ||
		camp.provider !== traffic.yard.providerId ||
		camp.management !== CampManagement.MANAGED
	)
		throw new Error("No distinct, managed Yard predecessor.");
	const [current, prior] = await Promise.all([
		revision(scope, route, traffic, set, camp.stationId),
		revision(scope, route, traffic, previous, camp.stationId),
	]);
	const stable = restore ? current : prior;
	const candidate = restore ? prior : current;
	if (
		stable.service !== candidate.service ||
		stable.physicalIdHash === candidate.physicalIdHash
	)
		throw new Error("Traffic needs two verified revisions of one service.");
	async function confirm(compensating = false) {
		if ((await scope.desired.current(campId))?.setId !== set.setId)
			throw new Error("The Yard Set changed during routing.");
		if (restore || compensating || percent === 0) return;
		const status = await scope.desired.status(campId);
		const live = status?.resources.find(
			(row) => row.resource === traffic?.resource,
		);
		if (
			status?.setId !== set.setId ||
			status.status !== ReconcileStatus.CONVERGED ||
			!live?.healthy ||
			digest(live.physicalId) !== current.physicalIdHash
		)
			throw new Error("The selected Yard target is no longer ready.");
	}
	await confirm();
	const request = Object.freeze({
		campId,
		station: camp.stationId,
		junction: route.junction,
		stable,
		candidate,
	});
	const context = await traffic.routing(request);
	const generation = routeScope(context);
	const waitedSeconds = context.precondition.ttl?.waitedSeconds ?? 0;
	const incumbentPlan = effectivePlan(context);
	const { port, topology, stableBackendId, candidateBackendId } = context;
	if (
		port.provider !== traffic.provider ||
		topology.stationId !== camp.stationId ||
		topology.tenantId !== scope.base.tenant ||
		topology.service !== stable.service ||
		topology.backends.length !== 2 ||
		!isDeepStrictEqual(
			[...context.offerings].sort(),
			yardTrafficPin(traffic).offerings,
		) ||
		digest(stableBackendId) !== stable.physicalIdHash ||
		digest(candidateBackendId) !== candidate.physicalIdHash ||
		topology.backends.some((backend) => backend.service !== stable.service) ||
		![stableBackendId, candidateBackendId].every((id) =>
			topology.backends.some((backend) => backend.id === id),
		) ||
		incumbentPlan.intent.service !== stable.service ||
		incumbentPlan.intent.tenantId !== scope.base.tenant ||
		incumbentPlan.stationId !== camp.stationId ||
		incumbentPlan.railHash !== topology.railHash
	)
		throw new Error(
			"The Station route does not match the verified Yard revisions.",
		);
	const matches = (expected: number) => {
		const weights = new Map([
			[stableBackendId, 100 - expected],
			[candidateBackendId, expected],
		]);
		return (
			incumbentPlan.backends.length ===
				(expected === 0 || expected === 100 ? 1 : 2) &&
			incumbentPlan.backends.every(
				(b) => b.weight !== undefined && b.weight === weights.get(b.id),
			) &&
			new Set(incumbentPlan.backends.map((b) => b.id)).size ===
				incumbentPlan.backends.length
		);
	};
	if (
		stage &&
		percent !== 0 &&
		(!matches(stage.expected) ||
			(stage.expected > 0 && incumbentPlan.planId !== stage.activeId))
	)
		throw new Error("The active Station route is not the last verified split.");
	const source =
		restore && !matches(0)
			? await rollbackSource(scope, campId, previous, incumbentPlan.planId)
			: undefined;
	if (percent === 0 && !matches(0)) {
		const share = source?.share ?? stage?.routes.get(incumbentPlan.planId);
		if (!share || !matches(share))
			throw new Error("The rollout cannot reverse a different Station route.");
	}
	async function incumbentActive() {
		const observed = await port.status(incumbentPlan.planId);
		return (
			observed?.planId === incumbentPlan.planId &&
			observed.active === true &&
			observed.realized === "full"
		);
	}
	const shifter = createCutoverTrafficShifter({
		now: scope.base.now,
		store: scope.base.store,
		routing: async () => ({
			...context,
			incumbentPlan,
			async beforeApply(plan, phase, step) {
				await confirm(phase === "restore");
				await context.beforeApply(plan, phase, step);
				await authorize?.();
			},
			async revalidate(expected, phase, proposed) {
				await context.revalidate?.(expected, phase, proposed);
				const fresh = await traffic.routing(request);
				if (
					!isDeepStrictEqual(generation, routeScope(fresh)) ||
					!isDeepStrictEqual(expected, effectivePlan(fresh)) ||
					proposed.backends.some(
						(backend) =>
							!fresh.topology.backends.some(
								(live) => live.id === backend.id && live.healthy,
							),
					) ||
					!((fresh.precondition.ttl?.waitedSeconds ?? 0) >= waitedSeconds)
				)
					throw new Error("Station route changed during checkpoint.");
				await confirm(phase === "restore");
				if (
					(stage &&
						!isDeepStrictEqual(
							stage,
							await requestedStage(scope, campId, stage.planId, set, false),
						)) ||
					(source &&
						!isDeepStrictEqual(
							source,
							await rollbackSource(
								scope,
								campId,
								previous,
								incumbentPlan.planId,
							),
						))
				)
					throw new Error("The Yard rollout changed during checkpoint.");
			},
		}),
	});
	async function restored() {
		if (
			percent !== 0 ||
			!matches(0) ||
			!topology.backends.some((b) => b.id === stableBackendId && b.healthy) ||
			!(await incumbentActive())
		)
			return false;
		await confirm();
		return true;
	}
	async function serving(final: boolean) {
		const share = incumbentPlan.backends.find(
			(b) => b.id === candidateBackendId,
		)?.weight;
		const id = incumbentPlan.planId.split(":")[0] ?? "";
		if (
			!share ||
			(final && share !== 100) ||
			!isRollout(id) ||
			!matches(share) ||
			incumbentPlan.planId !== cutoverPlanId(stagePlanId(id, campId, share)) ||
			!incumbentPlan.backends.every((b) =>
				topology.backends.some((live) => live.id === b.id && live.healthy),
			)
		)
			return false;
		const rollout = foldRollout(
			id,
			await ledger(scope, ROLLOUT_LEDGER.stream(id)),
		);
		if (
			!rollout ||
			rollout.refused ||
			rollout.rollback ||
			rollout.freightId !== set.freightId ||
			rollout.observedExposure.get(campId) !== share ||
			(final && rollout.finished?.status !== "promoted")
		)
			return false;
		const { promotionId } = rollout.plan;
		const promotion = foldPromotion(
			promotionId,
			await ledger(scope, CD_STREAMS.promotion(promotionId)),
		);
		const progress = promotion?.camps.get(campId);
		if (
			progress?.steps.get(STEP.applied)?.handle !== set.setId ||
			progress.steps.get(STEP.rollout)?.handle !== id ||
			(final && progress.terminal !== "promoted") ||
			!(await incumbentActive())
		)
			return false;
		await confirm();
		return true;
	}
	return { shifter, restored, serving, provider: port.provider };
}

export async function yardServing(
	scope: RoutingScope,
	route: YardRoute,
	set: SetRecord,
	final: boolean,
) {
	const { traffic } = route;
	if (!traffic) return false;
	const campId = asCamp(set.campId);
	if (set.predecessorSetId) {
		const restore = set.origin === SetOrigin.ROLLBACK;
		const status = await cutover(
			scope,
			route,
			campId,
			set,
			restore,
			restore ? 0 : 100,
		);
		return restore ? status.restored() : status.serving(final);
	}
	const camp = await scope.topology.camp(campId);
	if (
		!camp ||
		traffic.yard !== route.yard ||
		camp.yardId !== route.yard.name ||
		camp.provider !== route.yard.providerId ||
		camp.management !== CampManagement.MANAGED
	)
		return false;
	const stable = await revision(scope, route, traffic, set, camp.stationId);
	const context = await traffic.routing({
		campId,
		station: camp.stationId,
		junction: route.junction,
		stable,
		candidate: stable,
	});
	const { port, topology, stableBackendId, offerings } = context;
	const incumbentPlan = effectivePlan(context);
	const [active] = incumbentPlan.backends;
	if (
		port.provider !== traffic.provider ||
		!isDeepStrictEqual(
			[...offerings].sort(),
			yardTrafficPin(traffic).offerings,
		) ||
		topology.stationId !== camp.stationId ||
		topology.tenantId !== scope.base.tenant ||
		topology.service !== stable.service ||
		!topology.backends.some(
			(b) =>
				b.id === stableBackendId && b.service === stable.service && b.healthy,
		) ||
		digest(stableBackendId) !== stable.physicalIdHash ||
		incumbentPlan.intent.service !== stable.service ||
		incumbentPlan.intent.tenantId !== scope.base.tenant ||
		incumbentPlan.stationId !== camp.stationId ||
		incumbentPlan.railHash !== topology.railHash ||
		incumbentPlan.backends.length !== 1 ||
		active?.id !== stableBackendId ||
		active.weight !== 100
	)
		return false;
	const observed = await port.status(incumbentPlan.planId);
	return (
		observed?.planId === incumbentPlan.planId &&
		observed.active === true &&
		observed.realized === "full" &&
		(await scope.desired.current(campId))?.setId === set.setId
	);
}

export function yardVerifySuite(
	scope: RoutingScope,
	routes: ReadonlyMap<string, YardRoute> | undefined,
	fallback: VerifyPort,
): VerifyPort {
	return {
		async run(input, ctx) {
			if (input.suite !== YARD_SERVING_SUITE) return fallback.run(input, ctx);
			const route = routes?.get(input.campId);
			const set = await scope.desired.current(input.campId);
			if (
				ctx.tenant === scope.base.tenant &&
				route?.traffic &&
				set?.freightId === input.freightId &&
				(await yardServing(scope, route, set, false))
			)
				return { ok: true, value: { setId: set.setId } };
			return {
				ok: false,
				reasons: [
					create(ReasonRecordSchema, {
						code: "yard-traffic-unverified",
						message: "The Station has not confirmed this Yard traffic share.",
						remediation:
							"Verify the active routing plan, backend health and rollout journal.",
						subject: input.campId,
					}),
				],
			};
		},
	};
}

export function yardTrafficAdapter(
	scope: RoutingScope,
	routes: ReadonlyMap<string, YardRoute> | undefined,
	fallback: TrafficShifter = unconfiguredTraffic(),
	authorize?: (camp: string, freight: string, plan: string) => Promise<void>,
): TrafficShifter {
	async function stage(
		route: YardRoute,
		campId: CampId,
		planId: RoutingPlanId,
		observe: boolean,
	) {
		const set = await scope.desired.current(campId);
		if (!set || set.origin === SetOrigin.ROLLBACK)
			throw new Error("Stale traffic request.");
		if (!observe) await authorize?.(campId, set.freightId, set.planHash);
		const stage = await requestedStage(scope, campId, planId, set, observe);
		return {
			...(await cutover(
				scope,
				route,
				campId,
				set,
				false,
				stage.percent,
				stage,
				authorize && (() => authorize(campId, set.freightId, set.planHash)),
			)),
			percent: stage.percent,
		};
	}
	return {
		async offerings(campId) {
			const route = routes?.get(campId);
			return route
				? (route.traffic?.offerings ?? [])
				: fallback.offerings(campId);
		},
		async shift(input, ctx) {
			const { campId, plan, signal } = input;
			const route = routes?.get(campId);
			if (!route) return fallback.shift(input, ctx);
			signal.throwIfAborted();
			if (
				ctx.tenant !== scope.base.tenant ||
				plan.intent.tenantId !== ctx.tenant ||
				plan.intent.service !== String(campId)
			)
				throw new Error("Foreign traffic plan.");
			const { shifter, restored, provider, percent } = await stage(
				route,
				campId,
				plan.planId,
				false,
			);
			if (stageShare(plan) !== percent)
				throw new Error("Unapproved traffic share.");
			if (await restored())
				return parseApplyResult({
					planId: plan.planId,
					provider,
					realized: "full",
					appliedRules: 1,
					notes: [],
				});
			return shifter.shift(input, ctx);
		},
		async status(campId, planId) {
			const route = routes?.get(campId);
			if (!route) return fallback.status(campId, planId);
			const { shifter, restored, percent } = await stage(
				route,
				campId,
				planId,
				true,
			);
			if (percent === 0)
				return (await restored())
					? { planId, active: true, realized: "full", notes: [] }
					: null;
			return shifter.status(campId, planId);
		},
	};
}

export async function restoreYardTraffic(
	scope: RoutingScope,
	route: YardRoute,
	set: SetRecord,
	ctx: CdContext,
	signal: AbortSignal,
	write: boolean,
	authorize?: () => Promise<void>,
) {
	if (!route.traffic || set.origin !== SetOrigin.ROLLBACK) return;
	signal.throwIfAborted();
	if (ctx.tenant !== scope.base.tenant) throw new Error("Foreign rollback.");
	const campId = asCamp(set.campId);
	const { shifter, restored } = await cutover(
		scope,
		route,
		campId,
		set,
		true,
		0,
		undefined,
		authorize,
	);
	const receipt = () =>
		recordYardObservation(scope.base.store, ctx, {
			camp: campId,
			freightId: set.freightId,
			setId: set.setId,
		});
	if (await restored()) {
		await receipt();
		return;
	}
	if (!write) throw new Error("Yard traffic needs restoration.");
	const plan = stageRoutingPlan({
		rolloutId: rollbackId(set.setId),
		campId,
		tenant: ctx.tenant,
		percent: 0,
		atMs: ctx.now(),
	});
	const result = await shifter.shift({ campId, plan, signal }, ctx);
	const observed = await shifter.status(campId, plan.planId);
	if (
		result.realized !== "full" ||
		!observed?.active ||
		observed.realized !== "full"
	)
		throw new Error("Station could not confirm rollback of Yard traffic.");
	const effective = await cutover(scope, route, campId, set, true, 0);
	if (!(await effective.restored()))
		throw new Error("The stable Yard target is not serving all traffic.");
	await receipt();
}
