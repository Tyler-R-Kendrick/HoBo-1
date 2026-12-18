import { AUTH_SCHEMA, COST_SCHEMA, MANIFEST_SCHEMA } from "@hobo/core";
import { type JsonObject, parseJsonObject } from "@hobo/core/json";
import {
	type ManifestBundle,
	publishMappedManifest,
} from "@hobo/core/provider-mapping";
import {
	EQUIVALENCE_CLASSES,
	INITIAL_CAPABILITY_PORTS,
	type InitialCapabilityPort,
} from "./equivalence.js";

// The schema ids are platform contract, so they live in @hobo/core and are
// re-exported here to keep this package's public surface unchanged.
export {
	AUTH_SCHEMA,
	CAPABILITIES_SCHEMA,
	COST_SCHEMA,
	MANIFEST_SCHEMA,
} from "@hobo/core";

export const CONVEX_PROVIDER_ID = "@hobo/data-convex";

export const DEFAULT_REGIONS = ["us"];

export type PublishedManifestDocuments = ManifestBundle;

// Declared marginal-cost facts per equivalence class — REAL public list-price
// magnitudes (representative usage SKUs from Convex's public pricing page,
// declared-provider source), so min-cost ranking has honest inputs rather
// than uniform zeros.
export const COST_FACTS = {
	"web/service": {
		sku: "convex.function.call",
		unit: "call",
		marginalPrice: "0.0000020",
		included: 1_000_000,
	},
	"database/reactive": {
		sku: "convex.db.gb-month",
		unit: "GB-month",
		marginalPrice: "0.2000",
		included: 0,
	},
	objectStore: {
		sku: "convex.files.gb-month",
		unit: "GB-month",
		marginalPrice: "0.0300",
		included: 1,
	},
} satisfies Record<
	InitialCapabilityPort,
	{ sku: string; unit: string; marginalPrice: string; included: number }
>;

export interface ConvexManifestInput {
	providerId?: string;
	regions?: string[];
	ports?: InitialCapabilityPort[];
}

export function publishCapabilityManifest(
	input: ConvexManifestInput = {},
): PublishedManifestDocuments {
	const providerId = input.providerId ?? CONVEX_PROVIDER_ID;
	const regions = input.regions ?? DEFAULT_REGIONS;
	const ports = input.ports ?? [...INITIAL_CAPABILITY_PORTS];
	return publishMappedManifest({
		providerId,
		regions,
		ports,
		classes: EQUIVALENCE_CLASSES,
		rates: COST_FACTS,
		transcribedOn: "2026-08-04",
		status: () => "estimate",
		auth: {
			mode: "deploy-key-brokered",
			tokenAudience: "convex.management",
			exchange: "hobo:brokered-deploy-token",
		},
	});
}

export interface PublishedManifestParseResult {
	ok: boolean;
	errors: string[];
	index: JsonObject;
	capabilities: JsonObject;
	auth: JsonObject;
	cost: JsonObject;
}

/**
 * Parse-don't-validate boundary: untrusted well-known manifest documents become
 * a parsed derived type or structured errors — no broad DTO checks downstream.
 */
export function parsePublishedManifest(
	documents: PublishedManifestDocuments,
): PublishedManifestParseResult {
	const index = parseJsonObject(
		documents["/.well-known/capability-manifest/index.json"],
	);
	const capabilities = parseJsonObject(
		documents["/.well-known/capability-manifest/capabilities.json"],
	);
	const auth = parseJsonObject(
		documents["/.well-known/capability-manifest/auth.json"],
	);
	const cost = parseJsonObject(
		documents["/.well-known/capability-manifest/cost.json"],
	);
	const errors: string[] = [];

	if (index.manifestSchema !== MANIFEST_SCHEMA) {
		errors.push(`index.manifestSchema must be ${MANIFEST_SCHEMA}`);
	}
	if (auth.schema !== AUTH_SCHEMA) {
		errors.push(`auth.schema must be ${AUTH_SCHEMA}`);
	}
	if (cost.schema !== COST_SCHEMA) {
		errors.push(`cost.schema must be ${COST_SCHEMA}`);
	}
	if ("staticKey" in auth || "clientSecret" in auth || "deployKey" in auth) {
		errors.push("auth must not publish static secrets");
	}
	if (auth.staticSecrets !== false) {
		errors.push("auth.staticSecrets must be false (brokered deploy keys only)");
	}
	if (
		!Array.isArray(capabilities.capabilities) ||
		capabilities.capabilities.length === 0
	) {
		errors.push("capabilities.capabilities must be non-empty");
	}

	return {
		ok: errors.length === 0,
		errors,
		index,
		capabilities,
		auth,
		cost,
	};
}
