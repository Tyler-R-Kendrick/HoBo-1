import type { Providers } from "@alchemy.run/rivet";
import type {
	AlchemyPrimitiveInput,
	AlchemyPrimitiveMapper,
} from "@hobo/iac-alchemy/bindle-contract";
import { AlchemyIacError } from "@hobo/iac-alchemy/errors";
import {
	isRivetDocumentBinding,
	type RivetDocumentBinding,
} from "@hobo/runtime-rivet";
import * as Effect from "effect/Effect";
import {
	bindRivetStandaloneSource,
	type RivetStandaloneSource,
	rivetStandaloneResource,
} from "./rivet-standalone.js";

export type RivetDocumentSource = RivetStandaloneSource<RivetDocumentBinding>;

export function bindRivetDocumentSource(
	input: RivetDocumentSource,
): RivetDocumentSource {
	const source = bindRivetStandaloneSource(
		input,
		isRivetDocumentBinding,
		"document",
	);
	if (source.binding.semanticDigest !== source.sourceFence.environmentDigest)
		throw new AlchemyIacError(
			"RIVET_SOURCE_MISMATCH",
			"the document actor does not match the host-attested environment",
		);
	return source;
}
export function rivetDocumentResource(input: RivetDocumentSource) {
	const source = bindRivetDocumentSource(input);
	return rivetStandaloneResource(
		source,
		(binding) =>
			isRivetDocumentBinding(binding) &&
			binding.semanticDigest === source.sourceFence.environmentDigest,
		"document",
		"rivet-document",
	);
}
export function createRivetDocumentMapper<Entrypoint, Requirements>(
	input: RivetDocumentSource,
): AlchemyPrimitiveMapper<Entrypoint, Requirements, Providers> {
	const source = bindRivetDocumentSource(input);
	const validate = (value: AlchemyPrimitiveInput<Entrypoint, Requirements>) => {
		const allowed = value.declaration.declaredAllow;
		if (
			value.bindleName !== source.bindleName ||
			value.declaration.kind !== "data" ||
			value.declaration.name !== source.resourceName ||
			value.declaration.stableId !== `data:${source.resourceName}` ||
			value.entrypoint !== undefined ||
			allowed.length > 2 ||
			(allowed.length > 0 && allowed[0] !== "read" && allowed[0] !== "write") ||
			(allowed.length > 1 && allowed[1] !== "read" && allowed[1] !== "write") ||
			(allowed.length === 2 && allowed[0] === allowed[1]) ||
			value.declaration.dependsOn.length !== 0 ||
			value.declaration.annotations.length !== 0 ||
			Object.keys(value.dependencyDeclarations).length !== 0
		)
			throw new AlchemyIacError(
				"PRIMITIVE_UNSUPPORTED",
				"the data declaration does not match its verified Rivet document source",
			);
		bindRivetDocumentSource(source);
	};
	const mapper: AlchemyPrimitiveMapper<Entrypoint, Requirements, Providers> = {
		resourceTypes: Object.freeze(["Rivet.DurableObject"]),
		operations: Object.freeze(["read", "write"]),
		annotations: Object.freeze([]),
		bindsEntrypoint: false,
		limitations: Object.freeze([
			"The standalone document actor supports scoped reads and atomic writes through a host-verified client. Query, administration and application dependency bindings are unsupported.",
			"The host must attest the exact actor, source, transport and exclusive durable storage, enforce quotas, and reconcile uncertain mutations.",
			"A supplied pricing model must cover the actor and its storage; individual document calls do not perform budget admission.",
		]),
		validate,
		build: (value) => {
			validate(value);
			if (Object.keys(value.dependencies).length !== 0)
				throw new AlchemyIacError(
					"BINDLE_GRAPH_UNSUPPORTED",
					"the standalone document actor cannot bind dependencies",
				);
			return rivetDocumentResource(source).pipe(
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
