import type { CampTier } from "@hobo/core";

export const TOPOLOGY_CONTRACT_VERSION = "hobo.topology-objects/v1" as const;

/** Provider-neutral JSON value for resolver/resource config (no secrets). */
export type JsonValue =
	| null
	| boolean
	| number
	| string
	| readonly JsonValue[]
	| Readonly<{ readonly [key: string]: JsonValue }>;

export interface ResolverPin {
	readonly slot: string;
	readonly resolverId: string;
}

export interface PrimitiveResolverConfig {
	readonly require: readonly string[];
	readonly prefer: readonly string[];
	readonly pins: readonly ResolverPin[];
	readonly properties: Readonly<Record<string, JsonValue>>;
	readonly labels: Readonly<Record<string, string>>;
}

export interface ResourceSelector {
	readonly resourceKind?: string;
	readonly resourceName?: string;
	readonly portRef?: string;
	readonly labels?: Readonly<Record<string, string>>;
}

/**
 * Resource mapping selects classes/resolvers *within* the enclosing Yard provider.
 * No provider field — Yard already fixes provider.
 */
export interface ResourceMappingRule {
	readonly selector: ResourceSelector;
	readonly definitionId?: string;
	readonly resolverId?: string;
	readonly className?: string;
	readonly require: readonly string[];
	readonly prefer: readonly string[];
	readonly properties: Readonly<Record<string, JsonValue>>;
	readonly provider?: never;
	readonly providerId?: never;
}

export type ResourceMappingInput = Omit<
	ResourceMappingRule,
	"require" | "prefer" | "properties"
> &
	Partial<Pick<ResourceMappingRule, "require" | "prefer" | "properties">>;

/**
 * Provider-neutral Camp shape. A Camp does **not** own a Bindle and does **not**
 * choose a cloud provider. Provider is inherited from the enclosing Yard at
 * placement. Its logical identity survives a move; the Yard-scoped `id` names
 * one physical placement.
 */
export interface Camp {
	readonly kind: "camp";
	readonly contract: typeof TOPOLOGY_CONTRACT_VERSION;
	/** Camp local id (env name form); full id is yard-scoped at placement. */
	readonly id: string;
	readonly name: string;
	readonly env: string;
	readonly envType: string;

	readonly tier?: CampTier;
	readonly require: readonly string[];
	readonly prefer: readonly string[];
	readonly labels: Readonly<Record<string, string>>;
	readonly resolverConfig: PrimitiveResolverConfig;
	readonly resourceMappings: readonly ResourceMappingRule[];
	/** Optional substrate/runtime requirements (provider-neutral). */
	readonly runtimeRequirements: readonly string[];
	/**
	 * Derived only when camp is attached to a Yard for evidence/snapshots.
	 * Never an authored override that differs from the Yard.
	 */
	readonly derivedProviderId?: string;
	readonly enclosingYardId?: string;
	/** Stable logical identity across Yard placements. The placement's `id`
	 * remains Yard-scoped; this identifier names the same Camp after a move. */
	readonly logicalId?: string;
	/** Provider-neutral declaration retained so moving cannot carry source Yard
	 * resolver overrides into the destination. */
	readonly placementDeclaration?: {
		readonly resolverConfig: PrimitiveResolverConfig;
		readonly resourceMappings: readonly ResourceMappingRule[];
	};
}

export interface CampConfig {
	readonly envType?: string;

	readonly logicalId?: string;
	/** One of `CAMP_TIERS`; stated, never inferred from the Camp's name. */
	readonly tier?: CampTier;
	readonly require?: readonly string[];
	readonly prefer?: readonly string[];
	readonly labels?: Readonly<Record<string, string>>;
	readonly resolverConfig?: Partial<PrimitiveResolverConfig>;
	readonly resourceMappings?: readonly ResourceMappingInput[];
	readonly runtimeRequirements?: readonly string[];
	readonly bindle?: never;
	readonly defaultProvider?: never;
	readonly tiers?: never;
	readonly bindings?: never;
	readonly runtime?: never;
}

export interface CampContract {
	readonly id: string;
	readonly env: string;
	readonly envType: string;
	readonly logicalId?: string;
	readonly require: readonly string[];
	readonly prefer: readonly string[];
	readonly labels: Readonly<Record<string, string>>;
	readonly runtimeRequirements: readonly string[];
}

export const EMPTY_RESOLVER_CONFIG: PrimitiveResolverConfig = Object.freeze({
	require: Object.freeze([] as string[]),
	prefer: Object.freeze([] as string[]),
	pins: Object.freeze([] as ResolverPin[]),
	properties: Object.freeze({}),
	labels: Object.freeze({}),
});
