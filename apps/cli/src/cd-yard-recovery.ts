import { isDeepStrictEqual } from "node:util";
import type { CdContext, FreightId, SetId, SetRecord } from "@hobo/cd-core";
import { parseDigest } from "@hobo/cd-core/artifacts";
import { asCamp } from "@hobo/cd-core/rollout";
import type { ResolvedDeploymentSet } from "@hobo/control-plane";
import type { CdRuntime } from "./cd-runtime.js";
import { verifyYardRollback } from "./cd-yard-migration.js";
import { readYardTrail } from "./cd-yard-trail.js";
import { isJsonObject, isJsonString } from "./json.js";

function deployment(set: ResolvedDeploymentSet) {
	return {
		matches: set.matches,
		secretRefs: set.secretRefs,
		progressive: set.progressive,
		dependencyOrder: set.plan.dependencyOrder,
		resources: set.plan.resources.map(({ realizationParameters, ...row }) => {
			const { yardSource: _source, ...parameters } =
				realizationParameters ?? {};
			return { ...row, parameters };
		}),
	};
}

export async function reviewYardRecovery(
	host: Pick<CdRuntime, "cd" | "config" | "productionYard">,
	ctx: CdContext,
	base: SetRecord,
	restore: SetId,
	freightId: FreightId,
	fresh: ResolvedDeploymentSet,
) {
	const { cd, productionYard } = host;
	const campId = asCamp(base.campId);
	const history = await cd.desired.history(campId);
	const start = history.findIndex((s) => s.setId === base.setId);
	const end = history.findIndex((s) => s.setId === restore);
	const ancestor = history[end];
	if (
		!productionYard ||
		start < 0 ||
		end <= start ||
		!ancestor ||
		ancestor.freightId !== freightId ||
		ancestor.tenant !== ctx.tenant ||
		ancestor.campId !== campId ||
		ancestor.environment !== fresh.environment
	)
		throw new Error(
			"Recovery requires an earlier Set of the selected release in this Camp.",
		);
	const target = await cd.desired.resolved(ancestor);
	if (
		target.tenant !== ctx.tenant ||
		target.campId !== campId ||
		target.environment !== fresh.environment ||
		target.planHash !== ancestor.planHash ||
		!isDeepStrictEqual(deployment(target), deployment(fresh))
	)
		throw new Error(
			"Historical Yard deployment no longer matches the approved bindings.",
		);
	const application =
		target.plan.resources[0]?.realizationParameters?.yardBinding;
	if (!isJsonObject(application) || !isJsonString(application.service))
		throw new Error("Missing historical application identity.");
	for (const row of target.plan.resources) {
		const pin = row.realizationParameters?.yardBinding;
		const [planned, validated] = await readYardTrail(
			cd.scope.base,
			ancestor,
			row.name,
		);
		if (
			!isJsonObject(pin) ||
			!isJsonObject(planned?.data) ||
			!isJsonObject(validated?.data) ||
			!isJsonString(planned.data.trailHash) ||
			!parseDigest(planned.data.trailHash) ||
			planned.data.trailHash !== validated.data.trailHash ||
			validated.data.artifactDigest !== pin.artifactDigest ||
			!isJsonString(validated.data.physicalIdHash) ||
			!parseDigest(validated.data.physicalIdHash)
		)
			throw new Error("Missing verified historical Yard service.");
	}
	const path = history.slice(start, end + 1);
	for (const [i, record] of path.entries()) {
		ctx.signal?.throwIfAborted();
		if (
			record.tenant !== ctx.tenant ||
			record.campId !== campId ||
			record.environment !== fresh.environment ||
			(record !== ancestor && record.predecessorSetId !== path[i + 1]?.setId)
		)
			throw new Error("Invalid Yard recovery lineage.");
		const prior =
			record === ancestor ? target : await cd.desired.resolved(record);
		if (
			prior.tenant !== ctx.tenant ||
			prior.campId !== campId ||
			prior.environment !== fresh.environment ||
			prior.planHash !== record.planHash ||
			!prior.plan.resources.length
		)
			throw new Error("Missing intervening deployment.");
		for (const row of prior.plan.resources) {
			const pin = row.realizationParameters?.yardBinding;
			if (
				!isJsonObject(pin) ||
				pin.service !== application.service ||
				pin.freight !== record.freightId ||
				pin.station !== application.station ||
				pin.junction !== application.junction ||
				pin.yard !== application.yard
			)
				throw new Error("Recovery cannot cross a different Yard application.");
			if (pin.traffic) {
				const binding = target.plan.resources.find((r) => r.name === row.name)
					?.realizationParameters?.yardBinding;
				if (
					!isJsonObject(binding) ||
					!isDeepStrictEqual(binding.traffic, pin.traffic)
				)
					throw new Error("Recovery cannot bypass the active traffic route.");
			}
		}
		if (prior.plan.resources[0]?.realizationParameters?.yardMigration)
			await verifyYardRollback(
				{ ...cd.scope.base, desired: cd.desired },
				{
					routes: productionYard.routes,
					station: host.config.stationId,
					tenant: ctx.tenant,
					campId,
				},
				record,
				ctx,
				productionYard.enrollment.file,
			);
	}
	return {
		target,
		path:
			path.length > 2
				? path.map((s) => [s.setId, s.resolvedSetDigest, s.gateDecisionId])
				: undefined,
	};
}
