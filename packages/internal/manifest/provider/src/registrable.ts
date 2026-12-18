import { create, toJson } from "@bufbuild/protobuf";
import type {
	CapabilityManifest,
	CloudProvider,
	Match,
	PortRequest,
} from "@hobo/core";
import {
	featureMatcher,
	isProviderImplementationId,
} from "@hobo/core/provider-mapping";
import {
	type CapabilityMapping,
	ProviderManifestSchema,
} from "./_generated/provider_manifest_pb.js";
import {
	type ParsedProviderManifest,
	parseProviderManifestJson,
} from "./parse.js";
import { activeMappings, toCapabilityManifest } from "./publish.js";

export type ManifestCapability = {
	readonly port: string;
	readonly mappingId: string;
	satisfies(req: PortRequest): Match;
	estimateCost(req: { port: string }): {
		marginalPrice: string;
		sku: string;
		unit: string;
		pricingStatus?: "unknown" | "estimate" | "verified-zero";
	};
};

export type ProviderImplementation = {
	readonly implementationId: string;
	readonly satisfies?: (
		mapping: Readonly<CapabilityMapping>,
		request: PortRequest,
		declared: Match,
	) => Match;
	readonly realize?: CloudProvider["realize"];
	readonly client?: CloudProvider["client"];
};
export type ManifestProvider = {
	readonly implementationId?: string;
	readonly realize?: CloudProvider["realize"];
	readonly client?: CloudProvider["client"];
	readonly id: string;
	readonly regions: string[];
	readonly capabilities: ManifestCapability[];
	readonly shadowedMappings: readonly string[];
	capabilityManifest(): CapabilityManifest;
};

type CostFact = {
	readonly port?: string;
	readonly sku?: string;
	readonly unit?: string;
	readonly marginalPrice?: string;
	readonly pricingStatus?: "unknown" | "estimate";
};

export function defineProvider(
	input: NonNullable<
		Parameters<typeof create<typeof ProviderManifestSchema>>[1]
	>,
	implementation?: ProviderImplementation,
): ManifestProvider {
	const result = parseProviderManifestJson(
		toJson(ProviderManifestSchema, create(ProviderManifestSchema, input)),
	);
	if (!result.ok)
		throw new Error(
			result.issues.map((issue) => `${issue.path} ${issue.message}`).join("\n"),
		);
	return providerFromManifest(result.manifest, implementation);
}
export function providerFromManifest(
	manifest: ParsedProviderManifest,
	implementation?: ProviderImplementation,
): ManifestProvider {
	if (
		implementation &&
		!isProviderImplementationId(implementation.implementationId)
	)
		throw new Error("Expected a versioned provider implementation ID");
	const match = implementation?.satisfies;
	const published = toCapabilityManifest(manifest);
	const facts = published.cost.facts as readonly CostFact[];
	const { active, shadowedMappings, regions } = activeMappings(manifest);
	const capabilities: ManifestCapability[] = [];
	for (const mapping of active.values()) {
		const fact = facts.find((candidate) => candidate.port === mapping.port);
		const declared = featureMatcher(mapping);
		capabilities.push({
			port: mapping.port,
			mappingId: mapping.id,
			satisfies: match
				? (request) =>
						request.port === mapping.port
							? match(mapping, request, declared(request))
							: { kind: "none" }
				: declared,
			estimateCost() {
				return {
					marginalPrice: fact?.marginalPrice ?? "0",
					sku: fact?.sku ?? `${published.providerId}:${mapping.port}`,
					unit: fact?.unit ?? "",
					pricingStatus: fact?.pricingStatus ?? "unknown",
				};
			},
		});
	}

	return {
		id: published.providerId,
		...(implementation
			? { implementationId: implementation.implementationId }
			: undefined),
		...(implementation?.realize
			? { realize: implementation.realize }
			: undefined),
		...(implementation?.client ? { client: implementation.client } : undefined),
		regions,
		capabilities,
		shadowedMappings,
		capabilityManifest: () => published,
	};
}
