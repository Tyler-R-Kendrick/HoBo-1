import {
	AUTH_SCHEMA,
	CAPABILITIES_SCHEMA,
	COST_SCHEMA,
	MANIFEST_SCHEMA,
	type ProviderTerms,
	parseProviderTerms,
	sortKeys,
	stableDigest,
} from "@hobo/core";
import {
	type JsonObject,
	type JsonValue,
	parseJsonObject,
} from "@hobo/core/json";
import { isJsonArray, isJsonObject, isJsonString } from "@hobo/core/json-value";
import {
	type ManifestBundle,
	monthlyRate,
	publishManifestBundle,
} from "@hobo/core/provider-mapping";

import {
	BUILD_MACHINE_CATEGORY,
	CATEGORY_PORTS,
	CATEGORY_SKUS,
	type ExecutionHostCategory,
	type ExecutionHostManifest,
	RUNNER_CATEGORY,
} from "./types.js";

// public-contract: the execution-host capability-manifest document schema id.
export const EXECUTION_HOST_MANIFEST_SCHEMA =
	"hobo.execution-host-capability-manifest/v1";
export {
	AUTH_SCHEMA,
	CAPABILITIES_SCHEMA,
	COST_SCHEMA,
	MANIFEST_SCHEMA,
} from "@hobo/core";

// public-contract: the provider id every published document carries.
export const GITHUB_RUNNER_PROVIDER_ID = "@hobo/runners-github";

export const DEFAULT_REGIONS = ["global"];

// Declared cost facts — GitHub Actions public list prices TRANSCRIBED BY HOBO
// from the vendor's published pricing page (Linux 2-core hosted runner
// $0.006/min; 2,000 included free minutes/month on the Free plan), so the
// Dispatcher's CreditLedgerView ranks by honest effective marginal cost
// instead of uniform zeros.
//
// These are ranking input, never billing input, and they are NOT attested by
// the provider — `declared-provider` distinguishes a declared fact from an
// `observed-executor` measured one, nothing more. Every fact carries the
// source URL it was transcribed from and the date a human last checked it;
// see COST_SOURCE below and ADR-0129 §5.
/**
 * Provenance for a transcribed cost fact (ADR-0129 §5). `sourceUrl` is the
 * vendor page the numbers came from and `transcribedOn` is the date a human
 * last reconciled them against it — deliberately NOT `signedAt`, which would
 * imply a provider attestation that does not exist.
 */
export interface CostProvenance {
	readonly sourceUrl: string;
	readonly transcribedOn: string;
}

// public-contract: where GitHub's published rates were read from, and when.
export const COST_SOURCE: CostProvenance = {
	sourceUrl:
		"https://docs.github.com/en/billing/managing-billing-for-your-products/about-billing-for-github-actions",
	transcribedOn: "2026-07-27",
};

/**
 * The vendor terms this adapter operates under (ADR-0129 §5). Registering a
 * provider means the operator's own agreement with that vendor governs the
 * usage HoBo will drive; GitHub's Actions terms in particular restrict
 * commercial resale of Actions and per-VM sharing.
 */
export type { ProviderTerms } from "@hobo/core";

// public-contract: GitHub's additional product terms covering Actions.
export const PROVIDER_TERMS: ProviderTerms = {
	url: "https://docs.github.com/en/site-policy/github-terms/github-terms-for-additional-products-and-features",
	reviewedOn: "2026-07-27",
};

export const COST_FACTS = {
	[RUNNER_CATEGORY]: {
		sku: CATEGORY_SKUS[RUNNER_CATEGORY],
		unit: "minute",
		marginalPrice: "0.0060",
		included: 2000,
	},
	[BUILD_MACHINE_CATEGORY]: {
		sku: CATEGORY_SKUS[BUILD_MACHINE_CATEGORY],
		unit: "minute",
		marginalPrice: "0.0060",
		included: 2000,
	},
} satisfies Record<
	ExecutionHostCategory,
	{ sku: string; unit: string; marginalPrice: string; included: number }
>;

export interface ExecutionHostManifestParseResult {
	ok: boolean;
	errors: string[];
	manifest: ExecutionHostManifest | undefined;
}

/**
 * Parse-don't-validate boundary for execution-host manifests: an untrusted
 * manifest document becomes a frozen derived manifest or structured errors —
 * the Dispatcher never re-checks raw fields downstream.
 */
export function parseExecutionHostManifest(
	raw: JsonValue | ExecutionHostManifest,
	options: { category?: ExecutionHostCategory } = {},
): ExecutionHostManifestParseResult {
	const errors: string[] = [];
	if (Object.prototype.toString.call(raw) !== "[object Object]") {
		return {
			ok: false,
			errors: ["manifest must be an object"],
			manifest: undefined,
		};
	}
	// SAFETY: object-shaped input is a JSON view at this parse boundary.
	const view = raw as JsonObject;
	if (view === undefined) {
		return {
			ok: false,
			errors: ["manifest must be an object"],
			manifest: undefined,
		};
	}
	if (view.schema !== EXECUTION_HOST_MANIFEST_SCHEMA) {
		errors.push(`schema must be ${EXECUTION_HOST_MANIFEST_SCHEMA}`);
	}
	const provider = isJsonObject(view.provider) ? view.provider : undefined;
	const category = isJsonString(provider?.category)
		? provider.category
		: undefined;
	if (category !== RUNNER_CATEGORY && category !== BUILD_MACHINE_CATEGORY) {
		errors.push("provider.category must be runner or build-machine");
	} else {
		if (options.category && category !== options.category) {
			errors.push(`provider.category must be ${options.category}`);
		}
		const capabilities = isJsonArray(view.capabilities)
			? view.capabilities
			: undefined;
		if (capabilities === undefined || capabilities.length !== 1) {
			errors.push("capabilities must contain exactly one execution-host port");
		} else {
			const first = isJsonObject(capabilities[0]) ? capabilities[0] : undefined;
			if (first?.port !== CATEGORY_PORTS[category]) {
				errors.push(`capabilities.0.port must be ${CATEGORY_PORTS[category]}`);
			}
		}
		const cost = isJsonObject(view.cost) ? view.cost : undefined;
		const facts = isJsonArray(cost?.facts) ? cost.facts : undefined;
		const fact = isJsonObject(facts?.[0]) ? facts[0] : undefined;
		if (cost?.schema !== COST_SCHEMA) {
			errors.push(`cost.schema must be ${COST_SCHEMA}`);
		}
		if (!fact) {
			errors.push("cost.facts must be non-empty");
		} else {
			if (fact.sku !== CATEGORY_SKUS[category]) {
				errors.push(`cost.facts.0.sku must be ${CATEGORY_SKUS[category]}`);
			}
			const source = isJsonObject(fact.source) ? fact.source : undefined;
			if (source?.type !== "declared-provider") {
				errors.push("cost.facts.0.source.type must be declared-provider");
			}
			if (!isJsonString(source?.digest) || source.digest.length === 0) {
				errors.push("cost.facts.0.source.digest must be a non-empty string");
			}
		}
	}
	if (view.terms !== undefined && !parseProviderTerms(view.terms)) {
		errors.push("terms must contain an HTTPS URL and a calendar date");
	}
	if (!isJsonString(provider?.id) || provider.id.length === 0) {
		errors.push("provider.id must be a non-empty string");
	}
	if (errors.length !== 0) {
		return { ok: false, errors, manifest: undefined };
	}
	// SAFETY: parse checks above establish the ExecutionHostManifest field set.
	return {
		ok: true,
		errors,
		manifest: Object.freeze(raw as ExecutionHostManifest),
	};
}

export type PublishedManifestDocuments = ManifestBundle;
export interface GithubRunnerManifestInput {
	providerId?: string;
	regions?: string[];
}

export interface PublishedManifestParseResult {
	ok: boolean;
	errors: string[];
	index: JsonObject;
	capabilities: JsonObject;
	auth: JsonObject;
	cost: JsonObject;
}

type HostFeatures = {
	features: readonly string[];
	runsOn?: string;
	sharedCache?: { declaredHitRate: string };
};
type HostDefinition = {
	providerId: string;
	adapter: string;
	regions: readonly string[];
	terms: ProviderTerms;
	facts: typeof COST_FACTS;
	source: CostProvenance;
	hosts: Record<ExecutionHostCategory, HostFeatures>;
	auth: {
		mode: string;
		tokenAudience: string;
		exchange: string;
		substrate?: { vendor: string; exchange: string; tokenAudience: string };
	};
	secretError: string;
};
export function defineExecutionHostManifests(definition: HostDefinition) {
	function executionHostManifest(
		category: ExecutionHostCategory,
		options: { providerId?: string } = {},
	): ExecutionHostManifest {
		const providerId = options.providerId ?? definition.providerId;
		const port = CATEGORY_PORTS[category];
		const fact = definition.facts[category];

		return sortKeys({
			schema: EXECUTION_HOST_MANIFEST_SCHEMA,
			terms: { ...definition.terms },
			provider: {
				id: providerId,
				category,
				kind: "execution-host-provider",
				adapter: definition.adapter,
			},
			capabilities: [
				{
					port,
					interface:
						category === RUNNER_CATEGORY
							? "hobo:runner/job"
							: "hobo:build-machine/host",
					version: "0.1.0",
					stability: "preview",
					features: [...definition.hosts[category].features],
				},
			],
			cost: {
				schema: COST_SCHEMA,
				currency: "USD",
				facts: [
					{
						...monthlyRate(fact),
						source: {
							type: "declared-provider",
							digest: stableDigest({
								providerId,
								category,
								sku: fact.sku,
								marginalPrice: fact.marginalPrice,
								included: fact.included,
							}),
						},
					},
				],
			},
		});
	}

	function publishCapabilityManifest(
		input: GithubRunnerManifestInput = {},
	): PublishedManifestDocuments {
		const providerId = input.providerId ?? definition.providerId;
		const regions = input.regions ?? definition.regions;
		const categories: ExecutionHostCategory[] = [
			RUNNER_CATEGORY,
			BUILD_MACHINE_CATEGORY,
		];
		const capabilitiesDocument = {
			schema: CAPABILITIES_SCHEMA,
			providerId,
			terms: { ...definition.terms },
			capabilities: categories.map((category) => {
				const manifest = executionHostManifest(category, { providerId });
				const capability = manifest.capabilities[0];
				const { runsOn, sharedCache } = definition.hosts[category];

				if (capability === undefined)
					throw new Error(
						`execution host manifest for ${category} declares no capability`,
					);
				return {
					port: capability.port,
					interface: capability.interface,
					version: capability.version,
					stability: capability.stability,
					features: [...capability.features],
					regions: [...regions],
					...(runsOn === undefined ? undefined : { runsOn }),
					...(sharedCache === undefined
						? undefined
						: { sharedCache: { ...sharedCache } }),
					category,
				};
			}),
		};

		const authDocument = {
			schema: AUTH_SCHEMA,
			providerId,
			...definition.auth,
			broker: {
				issuer: "https://identity.hobo.local",
				tokenExchange: "urn:ietf:params:oauth:grant-type:token-exchange",
			},
			requiredClaims: ["sub", "aud", "exp", "scope"],
			staticSecrets: false,
		};
		const costDocument = {
			schema: COST_SCHEMA,
			providerId,
			currency: "USD",
			facts: categories.map((category) => {
				const fact = definition.facts[category];
				const { sharedCache } = definition.hosts[category];
				return {
					...(sharedCache === undefined
						? undefined
						: { sharedCache: { ...sharedCache } }),
					port: CATEGORY_PORTS[category],
					...monthlyRate(fact),
					source: {
						type: "declared-provider",
						documentRef: stableDigest({ providerId, sku: fact.sku }),
						...definition.source,
					},
				};
			}),
		};
		return publishManifestBundle(
			providerId,
			capabilitiesDocument,
			authDocument,
			costDocument,
			EXECUTION_HOST_MANIFEST_SCHEMA,
		);
	}
	function parsePublishedManifest(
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
		if ("staticKey" in auth || "clientSecret" in auth || "pat" in auth) {
			errors.push("auth must not publish static secrets");
		}
		if (auth.staticSecrets !== false) {
			errors.push(definition.secretError);
		}
		if (
			!Array.isArray(capabilities.capabilities) ||
			capabilities.capabilities.length !== 2
		) {
			errors.push(
				"capabilities.capabilities must declare exactly the two execution-host ports",
			);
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
	return {
		executionHostManifest,
		publishCapabilityManifest,
		parsePublishedManifest,
	};
}

const manifests = defineExecutionHostManifests({
	providerId: GITHUB_RUNNER_PROVIDER_ID,
	regions: DEFAULT_REGIONS,
	adapter: "github-actions",
	terms: PROVIDER_TERMS,
	source: COST_SOURCE,
	facts: COST_FACTS,
	hosts: {
		[RUNNER_CATEGORY]: { features: ["ci-job", "workflow-dispatch"] },
		[BUILD_MACHINE_CATEGORY]: { features: ["container-build", "ghcr-publish"] },
	},
	auth: {
		mode: "github-app-installation",
		tokenAudience: "api.github.com",
		exchange: "hobo:brokered-installation-token",
	},
	secretError:
		"auth.staticSecrets must be false (brokered installation tokens only)",
});

export const executionHostManifest = manifests.executionHostManifest;
export const publishCapabilityManifest = manifests.publishCapabilityManifest;
export const parsePublishedManifest = manifests.parsePublishedManifest;
