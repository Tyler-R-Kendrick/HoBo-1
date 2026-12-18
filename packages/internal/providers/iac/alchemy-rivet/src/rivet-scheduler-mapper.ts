import type { Providers } from "@alchemy.run/rivet";
import type {
	AlchemyPrimitiveInput,
	AlchemyPrimitiveMapper,
} from "@hobo/iac-alchemy/bindle-contract";
import { AlchemyIacError } from "@hobo/iac-alchemy/errors";
import {
	isRivetSchedulerBinding,
	type RivetSchedulerBinding,
} from "@hobo/runtime-rivet";
import * as Effect from "effect/Effect";
import {
	bindRivetStandaloneSource,
	type RivetStandaloneSource,
	rivetStandaloneResource,
} from "./rivet-standalone.js";

export type RivetSchedulerSource = RivetStandaloneSource<RivetSchedulerBinding>;
export function bindRivetSchedulerSource(
	input: RivetSchedulerSource,
): RivetSchedulerSource {
	const source = bindRivetStandaloneSource(
		input,
		isRivetSchedulerBinding,
		"scheduler",
	);
	if (source.binding.semanticDigest !== source.sourceFence.environmentDigest)
		throw new AlchemyIacError(
			"RIVET_SOURCE_MISMATCH",
			"the scheduler actor does not match the host-attested environment",
		);
	return source;
}
export function rivetSchedulerResource(input: RivetSchedulerSource) {
	const source = bindRivetSchedulerSource(input);
	return rivetStandaloneResource(
		source,
		(binding) =>
			isRivetSchedulerBinding(binding) &&
			binding.semanticDigest === source.sourceFence.environmentDigest,
		"scheduler",
		"rivet-scheduler",
	);
}
export function createRivetSchedulerMapper<Entrypoint, Requirements>(
	input: RivetSchedulerSource,
): AlchemyPrimitiveMapper<Entrypoint, Requirements, Providers> {
	const source = bindRivetSchedulerSource(input);
	const validate = (value: AlchemyPrimitiveInput<Entrypoint, Requirements>) => {
		if (
			value.bindleName !== source.bindleName ||
			value.declaration.kind !== "schedule" ||
			value.declaration.name !== source.resourceName ||
			value.declaration.stableId !== `schedule:${source.resourceName}` ||
			value.entrypoint !== undefined ||
			value.declaration.declaredAllow.length !== 0 ||
			value.declaration.dependsOn.length !== 0 ||
			value.declaration.annotations.length !== 0 ||
			Object.keys(value.dependencyDeclarations).length !== 0
		)
			throw new AlchemyIacError(
				"PRIMITIVE_UNSUPPORTED",
				"the schedule declaration does not match its verified Rivet scheduler source",
			);
		bindRivetSchedulerSource(source);
	};
	const mapper: AlchemyPrimitiveMapper<Entrypoint, Requirements, Providers> = {
		resourceTypes: Object.freeze(["Rivet.DurableObject"]),
		operations: Object.freeze([]),
		annotations: Object.freeze([]),
		bindsEntrypoint: false,
		limitations: Object.freeze([
			"The standalone actor requires a host-bound scheduler client; application dependency bindings and static schedule annotations are unsupported.",
			"Recurring intervals must be at least five seconds; explicit start times and jitter are unsupported.",
			"Cron uses UTC with numeric, wildcard or wildcard-step minute, hour and month fields.",
			"Day-of-month 1–31 or weekday 0–6 may use numeric or wildcard-step values, but not both; impossible dates are denied.",
			"Weekdays also accept SUN, MON, TUE, WED, THU, FRI and SAT.",
			"Weekday numeric or uppercase named ranges must ascend; mixed endpoints are unsupported.",
			"Reconcile uncertain registrations before retrying.",
			"The supplied pricing model must cover actor execution and storage; individual scheduling calls do not perform budget admission.",
		]),
		validate,
		build: (value) => {
			validate(value);
			if (Object.keys(value.dependencies).length !== 0)
				throw new AlchemyIacError(
					"BINDLE_GRAPH_UNSUPPORTED",
					"the standalone scheduler cannot bind dependencies",
				);
			return rivetSchedulerResource(source).pipe(
				Effect.map((primary) => ({
					primary,
					resources: [primary],
					boundDependencies: [],
				})),
			);
		},
	};
	return Object.freeze(mapper);
}
