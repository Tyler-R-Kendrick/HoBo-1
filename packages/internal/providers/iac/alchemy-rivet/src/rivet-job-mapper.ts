import type { Providers } from "@alchemy.run/rivet";
import type {
	AlchemyPrimitiveInput,
	AlchemyPrimitiveMapper,
} from "@hobo/iac-alchemy/bindle-contract";
import { AlchemyIacError } from "@hobo/iac-alchemy/errors";
import { isRivetJobBinding, type RivetJobBinding } from "@hobo/runtime-rivet";
import * as Effect from "effect/Effect";
import {
	bindRivetStandaloneSource,
	type RivetStandaloneSource,
	rivetStandaloneResource,
} from "./rivet-standalone.js";

export function hasDisabledJobReplay(
	annotations: readonly {
		readonly provider: string;
		readonly option: string;
		readonly config: object;
	}[],
): boolean {
	if (annotations.length !== 1) return false;
	const replay = annotations[0];
	if (replay?.provider !== "hobo" || replay.option !== "session-replay")
		return false;
	const fields = Object.getOwnPropertyDescriptors(replay.config);
	return (
		Object.keys(fields).length === 2 &&
		fields.enabled?.value === false &&
		fields.defaultSupply?.value === "kit-local-on"
	);
}

export type RivetJobSource = RivetStandaloneSource<RivetJobBinding>;
export function bindRivetJobSource(input: RivetJobSource): RivetJobSource {
	const source = bindRivetStandaloneSource(input, isRivetJobBinding, "job");
	if (source.binding.semanticDigest !== source.sourceFence.environmentDigest)
		throw new AlchemyIacError(
			"RIVET_SOURCE_MISMATCH",
			"the job actor does not match the host-attested environment",
		);
	return source;
}
export function rivetJobResource(input: RivetJobSource) {
	const source = bindRivetJobSource(input);
	return rivetStandaloneResource(
		source,
		(binding) =>
			isRivetJobBinding(binding) &&
			binding.semanticDigest === source.sourceFence.environmentDigest,
		"job",
		"rivet-job",
	);
}
export function createRivetJobMapper<Entrypoint, Requirements>(
	input: RivetJobSource,
): AlchemyPrimitiveMapper<Entrypoint, Requirements, Providers> {
	const source = bindRivetJobSource(input);
	const validate = (value: AlchemyPrimitiveInput<Entrypoint, Requirements>) => {
		if (
			value.bindleName !== source.bindleName ||
			value.declaration.kind !== "job" ||
			value.declaration.name !== source.resourceName ||
			value.declaration.stableId !== `job:${source.resourceName}` ||
			value.entrypoint !== undefined ||
			value.declaration.declaredAllow.length > 1 ||
			(value.declaration.declaredAllow.length === 1 &&
				value.declaration.declaredAllow[0] !== "submit") ||
			value.declaration.dependsOn.length !== 0 ||
			!hasDisabledJobReplay(value.declaration.annotations) ||
			Object.keys(value.dependencyDeclarations).length !== 0
		)
			throw new AlchemyIacError(
				"PRIMITIVE_UNSUPPORTED",
				"the job declaration does not match its verified Rivet job source",
			);
		bindRivetJobSource(source);
	};
	const mapper: AlchemyPrimitiveMapper<Entrypoint, Requirements, Providers> = {
		resourceTypes: Object.freeze(["Rivet.DurableObject"]),
		operations: Object.freeze(["submit"]),
		annotations: Object.freeze(["hobo:session-replay"]),
		bindsEntrypoint: false,
		limitations: Object.freeze([
			"The job completion is not reported; standalone clients must be host-bound.",
			"Application dependency bindings are unsupported; enabled replay is unsupported.",
			"Unknown submissions may have been accepted. Verified delivery recovers the receipt; other pending attempts remain unknown.",
			"Native delivery may retry; handlers must tolerate repeated execution.",
			"A supplied pricing model must cover execution and storage; individual submissions do not perform budget admission.",
		]),
		validate,
		build: (value) => {
			validate(value);
			if (Object.keys(value.dependencies).length !== 0)
				throw new AlchemyIacError(
					"BINDLE_GRAPH_UNSUPPORTED",
					"the standalone job cannot bind dependencies",
				);
			return rivetJobResource(source).pipe(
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
