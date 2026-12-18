import { isDeepStrictEqual } from "node:util";
import { toJsonString } from "@bufbuild/protobuf";
import {
	CD_STREAMS,
	type CdContext,
	PipelineRecordSchema,
	RolloutStrategy,
	SetOrigin,
	type SetRecord,
} from "@hobo/cd-core";
import { foldPromotion, planIdentity, STEP } from "@hobo/cd-core/promotion";
import { asCamp, stagePercentsFor } from "@hobo/cd-core/rollout";
import { parseVerificationSpec } from "@hobo/cd-core/verification";
import type { ResolvedDeploymentSet } from "@hobo/control-plane";
import type { CdRuntime } from "./cd-runtime.js";
import { yardMigrationStatus } from "./cd-yard-migration.js";
import type { YardRoute } from "./cd-yard-routes.js";
import {
	YARD_SERVING_SUITE,
	yardServing,
	yardTrafficPin,
} from "./cd-yard-traffic.js";
import { isJsonObject } from "./json.js";

type Host = Pick<CdRuntime, "cd" | "config"> & {
	readonly productionYard?:
		| {
				readonly routes: ReadonlyMap<string, YardRoute> | undefined;
				readonly enrollment: { readonly file: string };
		  }
		| undefined;
};

function trafficFor(
	route: YardRoute | undefined,
	resolved: ResolvedDeploymentSet,
) {
	const traffic = route?.traffic;
	const rows = resolved.plan.resources.filter((row) => {
		const pin = row.realizationParameters?.yardBinding;
		return isJsonObject(pin) && pin.traffic;
	});
	const pin = rows[0]?.realizationParameters?.yardBinding;
	if (!traffic && !rows.length) return false;
	if (
		!traffic ||
		rows.length !== 1 ||
		rows[0]?.name !== traffic.resource ||
		!isJsonObject(pin) ||
		!isDeepStrictEqual(pin.traffic, yardTrafficPin(traffic))
	)
		throw new Error(
			"Registered Station route and reviewed application disagree.",
		);
	return true;
}

export async function reviewedYardRollout(
	cd: Host["cd"],
	route: YardRoute | undefined,
	resolved: ResolvedDeploymentSet,
	bindle: string,
	base: SetRecord | undefined,
	restore: boolean,
) {
	const { campId } = resolved;
	const traffic = trafficFor(route, resolved);
	if (restore || !base) return;
	trafficFor(route, await cd.desired.resolved(base));
	if (!traffic) return;
	const policies = (await cd.pipelines.list())
		.filter((p) => p.bindle === bindle)
		.flatMap((pipeline) =>
			pipeline.nodes
				.filter((node) => node.campIds.includes(campId))
				.map((node) => ({ pipeline, node })),
		);
	const policy = policies[0];
	if (policies.length !== 1 || !policy)
		throw new Error(
			"Traffic requires one registered pipeline node for this Bindle and Camp.",
		);
	const { pipeline, node } = policy;
	const { strategy, verification } = node;
	const checks = verification && parseVerificationSpec(verification);
	const stages = stagePercentsFor(strategy, node.stagePercents);
	if (
		node.placement ||
		(strategy !== RolloutStrategy.CANARY &&
			strategy !== RolloutStrategy.BLUE_GREEN) ||
		!stages.ok ||
		(strategy === RolloutStrategy.CANARY && stages.value.length < 2) ||
		!checks?.ok ||
		checks.value.suites.some((s) => s.suite !== YARD_SERVING_SUITE)
	)
		throw new Error(
			"Yard traffic requires a verified canary or blue-green policy.",
		);
	return {
		request: { pipeline: pipeline.name, node: node.name, strategy },
		digest: planIdentity([
			toJsonString(PipelineRecordSchema, pipeline),
			node.name,
		]),
	};
}

export async function yardDeliveryStatus(
	host: Host,
	set: SetRecord,
	ctx: CdContext,
	id?: string,
): Promise<"pending" | "verified" | "breach"> {
	const { cd, productionYard } = host;
	const campId = asCamp(set.campId);
	if (
		!productionYard ||
		ctx.tenant !== set.tenant ||
		ctx.tenant !== cd.scope.base.tenant ||
		(await cd.desired.current(campId))?.setId !== set.setId
	)
		return "breach";
	const route = productionYard.routes?.get(campId);
	const resolved = await cd.desired.resolved(set);
	if (
		trafficFor(route, resolved) &&
		(!route || !(await yardServing(cd.scope, route, set, true)))
	)
		return "pending";
	if (
		!resolved.plan.resources[0]?.realizationParameters?.yardMigration ||
		set.origin === SetOrigin.ROLLBACK
	)
		return "verified";
	const ids = id
		? [id]
		: (await cd.promotions.list({ campId }))
				.filter((p) => p.freightId === set.freightId)
				.map((p) => p.promotionId);
	for (const promotion of ids) {
		const stream = CD_STREAMS.promotion(promotion);
		const events = [];
		for await (const event of cd.scope.base.store.read(stream)) {
			if (event.tenant !== ctx.tenant || event.streamId !== stream)
				return "breach";
			events.push(event);
		}
		const progress = foldPromotion(promotion, events)?.camps.get(campId);
		if (progress?.steps.get(STEP.applied)?.handle !== set.setId) continue;
		if (!progress.terminal) return "pending";
		if (progress.terminal !== "promoted") return "breach";
		return yardMigrationStatus(
			{ ...cd.scope.base, desired: cd.desired },
			{
				routes: productionYard.routes,
				station: host.config.stationId,
				tenant: ctx.tenant,
				campId,
			},
			set,
			ctx,
			productionYard.enrollment.file,
			progress.steps.get(STEP.expanded)?.handle,
			progress.steps.get(STEP.contracted)?.handle,
		);
	}
	return "breach";
}
