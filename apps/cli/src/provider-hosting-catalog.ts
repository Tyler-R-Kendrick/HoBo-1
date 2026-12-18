import { createHash } from "node:crypto";
import {
	AWS_LAMBDA_PRODUCT_ID,
	type AwsResolverOptions,
	awsResolverRegistry,
} from "@hobo/cloud-aws";
import {
	type CloudflareResolverOptions,
	cloudflareResolverRegistry,
} from "@hobo/cloud-cloudflare";
import {
	DIGITALOCEAN_APP_JOB_PRODUCT_ID,
	DIGITALOCEAN_APP_SERVICE_PRODUCT_ID,
	DIGITALOCEAN_APP_STATIC_SITE_PRODUCT_ID,
	DIGITALOCEAN_APP_WORKER_PRODUCT_ID,
	DIGITALOCEAN_DROPLET_PRODUCT_ID,
	type DigitalOceanResolverOptions,
	digitaloceanResolverRegistry,
} from "@hobo/cloud-digitalocean";
import {
	GITHUB_PAGES_SITE_PRODUCT_ID,
	type GithubPagesResolverOptions,
	githubResolverRegistry,
	loadSiteContent,
	parseGithubApiBinding,
	parseStaticSiteTree,
	readSiteBlob,
} from "@hobo/cloud-github";
import {
	HETZNER_CLOUD_SERVER_PRODUCT_ID,
	type HetznerResolverOptions,
	hetznerResolverRegistry,
} from "@hobo/cloud-hetzner";
import {
	type HostingerResolverOptions,
	hostingerResolverRegistry,
} from "@hobo/cloud-hostinger";
import {
	type LakebedResolverOptions,
	lakebedResolverRegistry,
} from "@hobo/cloud-lakebed";
import {
	NETLIFY_STATIC_DEPLOY_PRODUCT_ID,
	type NetlifyResolverOptions,
	netlifyResolverRegistry,
} from "@hobo/cloud-netlify";
import {
	NPM_AUTH_MODES,
	NPM_PACKAGE_VERSION_PRODUCT_ID,
	type NpmRegistryBinding,
	type NpmResolverOptions,
	npmResolverRegistry,
	parseNpmRegistryBinding,
} from "@hobo/cloud-npm";
import {
	OCI_REGISTRY_IMAGE_PRODUCT_ID,
	type OciRegistryCredential,
	type OciRegistryResolverOptions,
	ociLatin1Transport,
	ociRegistryResolverRegistry,
} from "@hobo/cloud-oci-registry";
import {
	type RailwayResolverOptions,
	railwayResolverRegistry,
} from "@hobo/cloud-railway";
import {
	VERCEL_EDGE_CONFIG_PRODUCT_ID,
	VERCEL_STATIC_DEPLOY_PRODUCT_ID,
	type VercelResolverOptions,
	vercelResolverRegistry,
} from "@hobo/cloud-vercel";
import { createNeonClaimableResolver } from "@hobo/data-neon";
import { createPrismaClaimableResolver } from "@hobo/data-prisma-postgres";
import { createUpstashTemporaryRedisResolver } from "@hobo/data-upstash";
import {
	type ClaimableOperationKeyDeriver,
	type JsonObject as CoreJsonObject,
	createBoundedFetchTransport,
	createClaimableOperationKeyDeriver,
	createResolverRegistry,
	type HttpTransport,
	type ResolveRequest,
	ResolverError,
	type ResourceResolver,
} from "@hobo-labs/core";
import {
	AZURE_CONTAINER_APPS_PRODUCT_ID,
	type AzureResolverOptions,
	azureResolverRegistry,
} from "@hobo-labs/platform-sdk/providers/azure";
import {
	GCP_CLOUD_RUN_JOB_PRODUCT_ID,
	GCP_CLOUD_RUN_PRODUCT_ID,
	type GcpResolverOptions,
	gcpResolverRegistry,
} from "@hobo-labs/platform-sdk/providers/gcp";
import { LOCAL_PROVIDER_ID } from "@hobo-labs/platform-sdk/providers/local";
import {
	type KubernetesResolverOptions,
	kubernetesResolverRegistry,
} from "@hobo-labs/platform-sdk/runtimes/kubernetes";
import type { createVerifiedHostingCredentialLease } from "./hosting-credential-scope.js";
import { isJsonString, type JsonObject, parseJsonObject } from "./json.js";
import type {
	HostingDesiredInput,
	HostingOperatingLiabilityReader,
	HostingResourceLifecycleReader,
	ProductionResolverBinding,
} from "./resolver-hosting-provider.js";

type Lease<T> = Awaited<
	ReturnType<typeof createVerifiedHostingCredentialLease<T>>
>;
type StringLease = Lease<string>;
type Common<T> = {
	readonly lease: Lease<T>;
	readonly transport?: HttpTransport;
	readonly observeOperatingLiability: HostingOperatingLiabilityReader;
	readonly observeLifecycle?: HostingResourceLifecycleReader;
};
type TokenEntry<P extends string, O> = Common<string> & {
	readonly providerId: P;
	readonly options: O;
};
type Auxiliary<T> = T extends (...args: never[]) => Promise<infer V>
	? Lease<V>
	: never;
type ScopeLease = Pick<
	StringLease,
	"binding" | "credentialRef" | "verifyCredentialScope"
>;

/** Each constructor is the shipped native driver, with version-pinned material
 * supplied by a verified lease. There is no ambient credential lookup here. */
export type HostingProviderCatalogEntry =
	| (Common<Awaited<ReturnType<AwsResolverOptions["resolveCredential"]>>> & {
			readonly providerId: "aws";
			readonly options: Omit<AwsResolverOptions, "resolveCredential">;
	  })
	| TokenEntry<"azure", Omit<AzureResolverOptions, "resolveCredential">>
	| TokenEntry<"gcp", Omit<GcpResolverOptions, "resolveCredential">>
	| TokenEntry<
			"cloudflare",
			Omit<CloudflareResolverOptions, "resolveCredential">
	  >
	| (TokenEntry<
			"digitalocean",
			Omit<
				DigitalOceanResolverOptions,
				"resolveCredential" | "resolveSpacesCredential"
			>
	  > & {
			readonly spacesLease?: Auxiliary<
				NonNullable<DigitalOceanResolverOptions["resolveSpacesCredential"]>
			>;
	  })
	| (TokenEntry<
			"hetzner",
			Omit<
				HetznerResolverOptions,
				| "resolveCredential"
				| "resolveObjectStorageCredential"
				| "resolveStorageBoxPassword"
			>
	  > & {
			readonly objectStorageLease?: Auxiliary<
				NonNullable<HetznerResolverOptions["resolveObjectStorageCredential"]>
			>;
			readonly storageBoxPasswordLeases?: ReadonlyMap<string, StringLease>;
	  })
	| (TokenEntry<
			"hostinger",
			Omit<
				HostingerResolverOptions,
				"resolveCredential" | "resolveDatabasePassword"
			>
	  > & { readonly databasePasswordLeases?: ReadonlyMap<string, StringLease> })
	| (TokenEntry<
			"kubernetes",
			Omit<KubernetesResolverOptions, "resolveCredential" | "resolveSecretData">
	  > & {
			readonly secretDataLeases?: ReadonlyMap<
				string,
				Lease<Readonly<Record<string, string>>>
			>;
	  })
	| TokenEntry<"netlify", Omit<NetlifyResolverOptions, "resolveCredential">>
	| TokenEntry<"vercel", Omit<VercelResolverOptions, "resolveCredential">>
	| TokenEntry<"railway", Omit<RailwayResolverOptions, "resolveCredential">>
	| TokenEntry<"npm", Omit<NpmResolverOptions, "resolveCredential">>
	| (Common<OciRegistryCredential> & {
			readonly providerId: "oci-registry";
			/** Source registries pull anonymously or by same-host mount here. */
			readonly options: Omit<OciRegistryResolverOptions, "resolveCredential">;
	  })
	| (TokenEntry<
			"github",
			Omit<
				GithubPagesResolverOptions,
				"resolveCredential" | "resolveDeploymentOidcToken"
			>
	  > & {
			/** Pages-deployment mode only: the workflow OIDC token, same account. */
			readonly deploymentOidcLease?: StringLease;
	  })
	| TokenEntry<
			"neon",
			Omit<
				Parameters<typeof createNeonClaimableResolver>[0],
				"deriveOperationKey"
			>
	  >
	| TokenEntry<
			"prisma",
			Omit<
				Parameters<typeof createPrismaClaimableResolver>[0],
				"deriveOperationKey"
			>
	  >
	| TokenEntry<
			"upstash",
			Omit<
				Parameters<typeof createUpstashTemporaryRedisResolver>[0],
				"deriveOperationKey"
			>
	  >
	| TokenEntry<"lakebed", Omit<LakebedResolverOptions, "resolveCredential">>
	| ExternalRegistryEntry
	| ComponentProviderEntry;

/** Registry shape every provider package exports as `<name>ResolverRegistry`. */
export interface HostingResolverRegistry {
	get(productId: string): ResourceResolver | undefined;
	list(): readonly ResourceResolver[];
}

/**
 * Hosting providers `@hobo/hobo` does not depend on (convex, flux,
 * webernetes, railway and browser-wasm). The composition root, which does
 * depend on them, binds each package's exported `<name>ResolverRegistry`
 * here; the catalog still pins the verified credential and refuses any
 * resolver outside the provider's declared delivery coverage.
 */
export type ExternalHostingProviderId =
	| "convex"
	| "flux"
	| "webernetes"
	| "browser-wasm";

export type ExternalRegistryEntry = Common<string> & {
	readonly providerId: ExternalHostingProviderId;
	/** Called once with the lease-pinned credential lookup. */
	readonly createRegistry: (
		resolveCredential: (credentialRef: string) => Promise<string>,
	) => HostingResolverRegistry;
};

/**
 * An out-of-tree platform realized only by `hobo:resolver` WASM components
 * (D6). Its resolvers arrive through `extraResolvers`; this entry supplies the
 * verified credential scope they are executed under.
 */
export type ComponentProviderEntry = Common<string> & {
	readonly providerId: "component";
	/** The components' `providerId`; never a native catalog id. */
	readonly componentProviderId: string;
};

export interface ProductionHostingCatalogOptions {
	/**
	 * Component resolvers (`@hobo/resolver-components` output, bound by the
	 * composition root). Each joins the entry whose native id equals its
	 * `providerId`, or the `component` entry naming that id. A product a
	 * shipped resolver already owns is refused, never shadowed.
	 */
	readonly extraResolvers?: readonly ResourceResolver[];
}

// Exact manifest/native mappings; no package-name trimming at the trust boundary.
const MANIFEST_IDS = Object.freeze({
	aws: "@hobo/cloud-aws",
	azure: "@hobo/cloud-azure",
	gcp: "@hobo/cloud-gcp",
	cloudflare: "@hobo/cloud-cloudflare",
	digitalocean: "@hobo/cloud-digitalocean",
	hetzner: "@hobo/cloud-hetzner",
	hostinger: "@hobo/cloud-hostinger",
	kubernetes: "@hobo/cloud-kubernetes",
	netlify: "@hobo/cloud-netlify",
	vercel: "@hobo/cloud-vercel",
	railway: "@hobo/cloud-railway",
	npm: "@hobo/cloud-npm",
	"oci-registry": "@hobo/cloud-oci-registry",
	github: "@hobo/cloud-github",
	neon: "@hobo/data-neon",
	prisma: "@hobo/data-prisma-postgres",
	upstash: "@hobo/data-upstash",
	lakebed: "@hobo/cloud-lakebed",
	convex: "@hobo/data-convex",
	flux: "@hobo/cloud-flux",
	webernetes: "@hobo/cloud-webernetes",
	"browser-wasm": "@hobo/cloud-browser-wasm",
});

const COMPONENT_PROVIDER_ID = /^[a-z0-9][a-z0-9.-]{0,62}$/u;

/** How a provider realizes traffic: an exported profile, or a typed refusal. */
export type ProviderTrafficCoverage =
	| { readonly kind: "profile"; readonly profileExport: string }
	| {
			readonly kind: "refused";
			readonly reason: string;
			readonly remediation: string;
	  };

// domain-view:
export type ProviderDeliveryCoverage =
	| {
			readonly packageName: string;
			readonly providerId: string;
			readonly realization: "resolver";
			/** Exported resolver registry or resolver factory. */
			readonly resolverExport: string;
			/** Exported `<NAME>_HOSTING_COVERAGE`, where the package publishes one. */
			readonly coverageExport?: string;
			/** Declared products, for packages the catalog binds without importing. */
			readonly resolvedProductIds?: readonly string[];
			readonly traffic: ProviderTrafficCoverage;
	  }
	| {
			readonly packageName: string;
			readonly providerId: string;
			readonly realization: "refused";
			readonly reason: string;
			readonly remediation: string;
	  };

function hosting(
	providerId: string,
	packageName: string,
	stem: string,
	extra: {
		readonly coverage?: boolean;
		readonly products?: string[];
		/** Traffic-profile stem when it differs from the registry stem. */
		readonly profileStem?: string;
	} = {},
): ProviderDeliveryCoverage {
	const constant = (value: string) =>
		value.replace(/[A-Z]/gu, (c) => `_${c}`).toUpperCase();
	const upper = constant(stem);
	const base = {
		packageName,
		providerId,
		realization: "resolver" as const,
		resolverExport: `${stem}ResolverRegistry`,
		traffic: Object.freeze({
			kind: "profile" as const,
			profileExport: `${constant(extra.profileStem ?? stem)}_TRAFFIC_ROUTING_PROFILE`,
		}),
	};
	const covered = extra.coverage
		? { ...base, coverageExport: `${upper}_HOSTING_COVERAGE` }
		: base;
	const row = extra.products
		? {
				...covered,
				resolvedProductIds: Object.freeze([...extra.products].sort()),
			}
		: covered;
	return Object.freeze(row);
}

const DATA_TRAFFIC = Object.freeze({
	kind: "refused" as const,
	reason:
		"A data store carries no request traffic HoBo routes; traffic offerings do not apply.",
	remediation:
		"Shift traffic on the workload that uses the store; move data with a Trails handover, never by routing.",
});

function data(
	providerId: string,
	packageName: string,
	resolverExport: string,
): ProviderDeliveryCoverage {
	return Object.freeze({
		packageName,
		providerId,
		realization: "resolver" as const,
		resolverExport,
		traffic: DATA_TRAFFIC,
	});
}

function refused(
	providerId: string,
	packageName: string,
	reason: string,
	remediation: string,
): ProviderDeliveryCoverage {
	return Object.freeze({
		packageName,
		providerId,
		realization: "refused" as const,
		reason,
		remediation,
	});
}

const NOT_A_TARGET =
	"bind a hosting provider for delivery; this package is wired by its own port";

export const PROVIDER_DELIVERY_COVERAGE: readonly ProviderDeliveryCoverage[] =
	Object.freeze([
		hosting("aws", "@hobo/cloud-aws", "aws"),
		hosting("azure", "@hobo/cloud-azure", "azure"),
		hosting("browser-wasm", "@hobo/cloud-browser-wasm", "browserWasm", {
			coverage: true,
			products: ["browser-wasm.guest/v1"],
		}),
		hosting("cloudflare", "@hobo/cloud-cloudflare", "cloudflare"),
		hosting("convex", "@hobo/data-convex", "convex", {
			coverage: true,
			products: ["convex.cloud-deployment/v1"],
		}),
		hosting("digitalocean", "@hobo/cloud-digitalocean", "digitalocean"),
		hosting("flux", "@hobo/cloud-flux", "flux", {
			coverage: true,
			products: ["flux.app/v1"],
		}),
		hosting("gcp", "@hobo/cloud-gcp", "gcp"),
		hosting("github", "@hobo/cloud-github", "github", {
			profileStem: "githubPages",
			products: [GITHUB_PAGES_SITE_PRODUCT_ID],
		}),
		hosting("hetzner", "@hobo/cloud-hetzner", "hetzner"),
		hosting("hostinger", "@hobo/cloud-hostinger", "hostinger"),
		hosting("kubernetes", "@hobo/cloud-kubernetes", "kubernetes"),
		hosting("lakebed", "@hobo/cloud-lakebed", "lakebed", {
			coverage: true,
		}),
		hosting("netlify", "@hobo/cloud-netlify", "netlify", {
			coverage: true,
		}),
		hosting("npm", "@hobo/cloud-npm", "npm", {
			products: [NPM_PACKAGE_VERSION_PRODUCT_ID],
		}),
		hosting("oci-registry", "@hobo/cloud-oci-registry", "ociRegistry", {
			coverage: true,
			products: [OCI_REGISTRY_IMAGE_PRODUCT_ID],
		}),
		hosting("railway", "@hobo/cloud-railway", "railway", {
			coverage: true,
		}),
		hosting("vercel", "@hobo/cloud-vercel", "vercel", { coverage: true }),
		hosting("webernetes", "@hobo/cloud-webernetes", "webernetes", {
			coverage: true,
			products: ["webernetes.pod/v1"],
		}),
		data("neon", "@hobo/data-neon", "createNeonClaimableResolver"),
		data(
			"prisma",
			"@hobo/data-prisma-postgres",
			"createPrismaClaimableResolver",
		),
		data(
			"upstash",
			"@hobo/data-upstash",
			"createUpstashTemporaryRedisResolver",
		),
		refused(
			"agentv",
			"@hobo/training-agentv",
			"agentV grades recorded agent trajectories; it is an evaluation engine, not a delivery target.",
			NOT_A_TARGET,
		),
		refused(
			"ax",
			"@hobo/training-ax",
			"ax is the built-in hobo:training-engine; it optimizes programs and hosts nothing.",
			NOT_A_TARGET,
		),
		refused(
			"cedar",
			"@hobo/policy-cedar",
			"Cedar is a policy engine behind the gate plane; it decides, it does not host.",
			NOT_A_TARGET,
		),
		refused(
			"config",
			"@hobo/cloud-config",
			"wasi:config/store is linked into a component at instantiation; there is no delivered resource.",
			"declare config on the workload; the component host links the store",
		),
		refused(
			"kafka",
			"@hobo/cloud-kafka",
			"Kafka is a messaging capability realized through the resource graph (realizeKafkaResources, attested apply by ResourceActors, D6), not a hosting product with a resolver.",
			"declare topics in the Bindle; they are applied as resource-graph changes, or bind a hosted queue such as @hobo/data-upstash",
		),
		refused(
			LOCAL_PROVIDER_ID,
			"@hobo/cloud-local",
			"The local provider supplies definitions for selection, but has no delivery resolver or local apply/down executor yet.",
			"use a delivery-capable hosting provider until local realization is wired into the runtime and composition root",
		),
		refused(
			"opa",
			"@hobo/policy-opa",
			"OPA is a policy engine behind the gate plane; it decides, it does not host.",
			NOT_A_TARGET,
		),
		refused(
			"ttl-sh",
			"@hobo/cloud-ttl-sh",
			"ttl.sh is an anonymous, expiring artifact transport for the anonymous deploy path; it never hosts or owns a resource.",
			"use it only to hand a pull reference to a host; promotion pins digests in a durable registry (@hobo/cd-core artifact store)",
		),
		refused(
			"turso",
			"@hobo/data-turso",
			"The libSQL EphemeralStatePort binding backs the hosted relay's cache; it is not a delivery target.",
			"bind a database provider with a resolver (neon, prisma) for delivered data",
		),
		refused(
			"vercel-blob",
			"@hobo/data-vercel-blob",
			"The Vercel Blob EphemeralStatePort binding backs the hosted relay's cache; it is not a delivery target.",
			"bind an objectStore provider with a resolver for delivered storage",
		),
		refused(
			"agent37",
			"@hobo/runners-agent37",
			"Agent37 sandboxes supply overflow CI runner capacity; CD never delivers to them (any CI may feed Freight).",
			"deliver to a hosting provider; runners are selected by @hobo/ci-core",
		),
		refused(
			"blacksmith",
			"@hobo/runners-blacksmith",
			"A CI runner executes builds; CD never delivers to it (any CI may feed Freight).",
			"deliver to a hosting provider; runners are selected by @hobo/ci-core",
		),
		refused(
			"depot",
			"@hobo/runners-depot",
			"A CI runner executes builds; CD never delivers to it (any CI may feed Freight).",
			"deliver to a hosting provider; runners are selected by @hobo/ci-core",
		),
		refused(
			"github-runner",
			"@hobo/runners-github",
			"A CI runner executes builds; CD never delivers to it (any CI may feed Freight).",
			"deliver to a hosting provider; runners are selected by @hobo/ci-core",
		),
	]);

/**
 * The typed refusal for delivering to a provider package that has no
 * realization path (I14), or `undefined` when it has one. Unknown names are
 * refused too, naming the out-of-tree escape (D6).
 */
export function providerDeliveryRefusal(
	providerIdOrPackage: string,
): ResolverError | undefined {
	const row = PROVIDER_DELIVERY_COVERAGE.find(
		(entry) =>
			entry.providerId === providerIdOrPackage ||
			entry.packageName === providerIdOrPackage,
	);
	if (row?.realization === "resolver") return undefined;
	if (row)
		return new ResolverError(
			"RESOLVER_PRODUCT_UNSUPPORTED",
			`${row.packageName}: ${row.reason} Remediation: ${row.remediation}`,
		);
	return new ResolverError(
		"RESOLVER_PRODUCT_UNSUPPORTED",
		`${JSON.stringify(providerIdOrPackage)} is not a catalogued provider. Remediation: register a signed hobo:resolver WASM component for it (D6) and add a component catalog entry`,
	);
}

function pinnedCredential<T>(lease: Lease<T>) {
	return async (ref: string) => {
		if (ref !== lease.credentialRef)
			throw new Error("provider IO requested an unverified credential version");
		return lease.resolveCredential();
	};
}

async function missingAuxiliaryCredential(): Promise<never> {
	throw new Error(
		"provider product requires independently enrolled credential material",
	);
}

function auxiliaryCredential<T>(primaryRef: string, lease: Lease<T>) {
	return async (ref: string) => {
		if (ref !== primaryRef)
			throw new Error(
				"provider IO requested an unverified primary credential version",
			);
		return lease.resolveCredential();
	};
}

function logicalCredential<T>(leases: ReadonlyMap<string, Lease<T>>) {
	return async (logicalId: string) => {
		const lease = leases.get(logicalId);
		if (!lease)
			throw new Error("provider resource has no enrolled credential material");
		return lease.resolveCredential();
	};
}

function claimableOptions(
	options: Pick<
		Parameters<typeof createNeonClaimableResolver>[0],
		"scope" | "repository" | "journal"
	>,
) {
	const repository = options.repository;
	const journal = options.journal;
	return {
		scope: Object.freeze({ ...options.scope }),
		repository: Object.freeze({
			persistence: repository.persistence,
			read: repository.read.bind(repository),
			write: repository.write.bind(repository),
			readObservation: repository.readObservation.bind(repository),
			writeObservation: repository.writeObservation.bind(repository),
		}),
		journal: Object.freeze({
			persistence: journal.persistence,
			claim: journal.claim.bind(journal),
			acknowledge: journal.acknowledge.bind(journal),
			uncertain: journal.uncertain.bind(journal),
		}),
	};
}

function privateClaimableKey(lease: StringLease): ClaimableOperationKeyDeriver {
	let captured: Promise<ClaimableOperationKeyDeriver> | undefined;
	return async (scope, request) => {
		if (
			scope.tenantId !== lease.binding.tenantId ||
			scope.providerAccountId !== lease.binding.providerAccountId
		)
			throw new Error(
				"private claimable key belongs to another tenant or account",
			);
		captured ??= lease.resolveCredential().then((material) => {
			if (!/^[A-Za-z0-9_-]{43,171}$/u.test(material))
				throw new Error(
					"claimable hosting requires a private canonical base64url key of at least 256 bits",
				);
			const key = Buffer.from(material, "base64url");
			if (
				key.length < 32 ||
				key.length > 128 ||
				key.toString("base64url") !== material
			)
				throw new Error(
					"claimable hosting requires a private canonical base64url key of at least 256 bits",
				);
			const derive = createClaimableOperationKeyDeriver(new Uint8Array(key));
			key.fill(0);
			return derive;
		});
		return (await captured)(scope, request);
	};
}

/** The id a binding is keyed and scoped by: the native id, or the component's. */
function catalogNativeId(entry: HostingProviderCatalogEntry): string {
	if (entry.providerId !== "component") return entry.providerId;
	const id = entry.componentProviderId;
	if (
		!COMPONENT_PROVIDER_ID.test(id) ||
		id === "component" ||
		Object.hasOwn(MANIFEST_IDS, id)
	)
		throw new ResolverError(
			"RESOLVER_PRODUCT_UNSUPPORTED",
			`component provider id ${JSON.stringify(id)} is malformed or shadows a native catalog provider. Remediation: give the component bundle its own provider id`,
		);
	return id;
}

function verifyNativeScope(entry: HostingProviderCatalogEntry) {
	const native = entry.lease.binding.nativeAccountRef;
	if (["neon", "prisma", "upstash"].includes(entry.providerId)) {
		switch (entry.providerId) {
			case "neon":
			case "prisma":
			case "upstash":
				if (
					entry.options.scope.tenantId !== entry.lease.binding.tenantId ||
					entry.options.scope.providerAccountId !==
						entry.lease.binding.providerAccountId
				)
					throw new Error(
						"claimable resolver scope differs from the verified tenant and account",
					);
		}
	}
	let expected: string;
	switch (entry.providerId) {
		case "aws":
			expected = `aws://accounts/${entry.lease.binding.providerAccountId}`;
			break;
		case "azure":
			expected = `azure://subscriptions/${entry.options.subscriptionId}/resourceGroups/${entry.options.resourceGroup}`;
			break;
		case "gcp":
			expected = `gcp://projects/${entry.options.projectId}`;
			break;
		case "cloudflare":
			expected = `cloudflare://accounts/${entry.options.accountId}`;
			break;
		case "netlify":
			expected = `netlify://accounts/${entry.options.accountId}`;
			break;
		case "railway":
			expected = `railway://projects/${entry.options.projectId}/environments/${entry.options.environmentId}`;
			break;
		case "npm":
			expected = `npm://registries/${encodeURIComponent(parseNpmRegistryBinding(entry.options.registry).base)}`;
			break;
		case "oci-registry":
			expected = `oci-registry://registries/${encodeURIComponent(entry.options.registry.host)}`;
			break;
		case "github":
			expected = `github://apis/${encodeURIComponent(parseGithubApiBinding(entry.options.api).base)}/accounts/${entry.lease.binding.providerAccountId}`;
			break;
		case "vercel":
			if (!entry.options.teamId)
				throw new Error(
					"production Vercel catalog requires an explicit team scope",
				);
			expected = `vercel://teams/${entry.options.teamId}`;
			break;
		case "kubernetes":
			expected = `kubernetes://clusters/${encodeURIComponent(new URL(entry.options.apiServerUrl).origin)}`;
			break;
		default:
			expected = `${catalogNativeId(entry)}://accounts/${entry.lease.binding.providerAccountId}`;
	}
	if (
		entry.lease.binding.providerId !== catalogNativeId(entry) ||
		native !== expected
	)
		throw new Error(
			"provider catalog native scope differs from verified credential scope",
		);
}

const OWNED_HOSTING_PRODUCTS = new Set([
	AWS_LAMBDA_PRODUCT_ID,
	AZURE_CONTAINER_APPS_PRODUCT_ID,
	GCP_CLOUD_RUN_PRODUCT_ID,
	GCP_CLOUD_RUN_JOB_PRODUCT_ID,
	DIGITALOCEAN_DROPLET_PRODUCT_ID,
	DIGITALOCEAN_APP_SERVICE_PRODUCT_ID,
	DIGITALOCEAN_APP_STATIC_SITE_PRODUCT_ID,
	DIGITALOCEAN_APP_WORKER_PRODUCT_ID,
	DIGITALOCEAN_APP_JOB_PRODUCT_ID,
	HETZNER_CLOUD_SERVER_PRODUCT_ID,
]);

/** Compile only metadata implemented by the selected native product. The graph
 * marker records ownership and cannot substitute for observed content identity. */
export function prepareHostingProviderDesired(
	providerId: HostingProviderCatalogEntry["providerId"],
	input: HostingDesiredInput,
): JsonObject {
	if (
		!input.logicalId ||
		!input.ownershipRef ||
		!input.operationId ||
		!/^sha256:[a-f0-9]{64}$/u.test(input.artifactId)
	)
		throw new Error(
			"hosting desired compilation requires complete immutable identity",
		);
	if (input.source && !input.physicalId)
		throw new Error(
			"existing hosting resource requires a pinned physical identity",
		);
	const result = { ...structuredClone(input.parameters) };
	if (input.source) return result;
	function metadata(field: string, value: string) {
		if (result[field] !== undefined && result[field] !== value)
			throw new Error(
				`desired.${field} conflicts with approved hosting metadata`,
			);
		result[field] = value;
	}
	if (
		providerId === "neon" ||
		providerId === "prisma" ||
		providerId === "upstash"
	)
		return result;
	// Provider-owned desired grammars (WP13 packages, components): the catalog
	// adds nothing the resolver would have to refuse as undeclared.
	if (
		providerId === "convex" ||
		providerId === "flux" ||
		providerId === "webernetes" ||
		providerId === "component"
	)
		return result;
	// Promote, never rebuild (I1): these resolvers pin the observed content.
	if (
		providerId === "lakebed" ||
		providerId === "browser-wasm" ||
		providerId === "npm" ||
		providerId === "oci-registry" ||
		providerId === "github"
	) {
		if (
			input.contentDigest === undefined ||
			!/^sha256:[a-f0-9]{64}$/u.test(input.contentDigest)
		)
			throw new Error(
				`${providerId} hosting requires the approved content digest of the delivered artifact`,
			);
		// An OCI image is identified by its manifest digest; the others by
		// the Freight blob digest (tarball, static-site tree index, capsule).
		metadata(
			providerId === "oci-registry" ? "digest" : "artifactDigest",
			input.contentDigest,
		);
		return result;
	}
	if (providerId === "railway") {
		if (!isJsonString(result.serviceId) || !result.serviceId)
			throw new Error(
				"Railway requires an explicitly approved existing service",
			);
		metadata("operationId", input.operationId);
		return result;
	}
	const immutableDeployment =
		(providerId === "netlify" &&
			input.productId === NETLIFY_STATIC_DEPLOY_PRODUCT_ID) ||
		(providerId === "vercel" &&
			input.productId === VERCEL_STATIC_DEPLOY_PRODUCT_ID);
	if (!input.source && !immutableDeployment) {
		if (
			providerId === "vercel" &&
			input.productId === VERCEL_EDGE_CONFIG_PRODUCT_ID
		)
			result.slug = input.logicalId;
		else result.name = input.logicalId;
		if (providerId === "azure")
			for (const alias of ["vaultName", "cacheName", "tableName"])
				if (result[alias] !== undefined) result[alias] = input.logicalId;
	}
	if (OWNED_HOSTING_PRODUCTS.has(input.productId)) {
		if (input.contentDigest !== undefined) {
			if (!/^sha256:[a-f0-9]{64}$/u.test(input.contentDigest))
				throw new Error("hosting content identity is malformed");
			const image = result.image;
			if (
				isJsonString(image) &&
				/@sha256:/u.test(image) &&
				!image.endsWith(`@${input.contentDigest}`)
			)
				throw new Error(
					"native image differs from the approved resource content digest",
				);
		}
		metadata(
			"ownershipRef",
			`sha256:${createHash("sha256")
				.update(
					JSON.stringify([
						"hobo.hosting-ownership/v1",
						providerId,
						input.productId,
						input.ownershipRef,
					]),
				)
				.digest("hex")}`,
		);
		metadata("artifactDigest", input.artifactId);
	}
	if (providerId === "netlify" || providerId === "vercel")
		metadata("operationId", input.operationId);
	return result;
}

/** Build both explicit plan aliases around the same immutable binding. Registry
 * discovery does not itself admit a financial effect; liability proof remains
 * mandatory at execution. Unsupported products have no executable resolver. */
export function createProductionHostingProviderCatalog(
	entries: readonly HostingProviderCatalogEntry[],
	options: ProductionHostingCatalogOptions = {},
): ReadonlyMap<string, ProductionResolverBinding> {
	const result = new Map<string, ProductionResolverBinding>();
	const pendingExtras = groupExtraResolvers(options.extraResolvers ?? []);
	for (const entry of entries) {
		verifyNativeScope(entry);
		const nativeId = catalogNativeId(entry);
		if (result.has(nativeId))
			throw new Error("duplicate production provider scope");
		const lease = entry.lease;
		const manifestId =
			entry.providerId === "component"
				? nativeId
				: MANIFEST_IDS[entry.providerId];
		if (
			!(entry.observeOperatingLiability instanceof Function) ||
			(entry.observeLifecycle !== undefined &&
				!(entry.observeLifecycle instanceof Function))
		)
			throw new Error(
				"production catalog requires authenticated financial readers",
			);
		const extras: ScopeLease[] = [];
		let registry: HostingResolverRegistry;
		switch (entry.providerId) {
			case "lakebed":
				registry = lakebedResolverRegistry({
					...entry.options,
					resolveCredential: pinnedCredential(entry.lease),
				});
				break;
			case "convex":
			case "flux":
			case "webernetes":
			case "browser-wasm":
				registry = externalRegistry(
					entry.providerId,
					entry.createRegistry,
					pinnedCredential(entry.lease),
				);
				break;
			case "component":
				registry = createResolverRegistry([]);
				break;
			case "aws":
				registry = awsResolverRegistry({
					...entry.options,
					resolveCredential: pinnedCredential(entry.lease),
				});
				break;
			case "azure":
				registry = azureResolverRegistry({
					...entry.options,
					resolveCredential: pinnedCredential(entry.lease),
				});
				break;
			case "gcp": {
				const nativeOptions = {
					...entry.options,
					resolveCredential: pinnedCredential(entry.lease),
				};
				if (entry.options.operationPoll)
					nativeOptions.operationPoll = Object.freeze({
						...entry.options.operationPoll,
					});
				registry = gcpResolverRegistry(nativeOptions);
				break;
			}
			case "cloudflare":
				registry = cloudflareResolverRegistry({
					...entry.options,
					resolveCredential: pinnedCredential(entry.lease),
				});
				break;
			case "digitalocean":
				if (entry.spacesLease) extras.push(entry.spacesLease);
				registry = digitaloceanResolverRegistry({
					...entry.options,
					resolveCredential: pinnedCredential(entry.lease),
					resolveSpacesCredential: entry.spacesLease
						? auxiliaryCredential(entry.lease.credentialRef, entry.spacesLease)
						: missingAuxiliaryCredential,
				});
				break;
			case "hetzner": {
				const boxPasswords = new Map(entry.storageBoxPasswordLeases);
				extras.push(...boxPasswords.values());
				if (entry.objectStorageLease) extras.push(entry.objectStorageLease);
				registry = hetznerResolverRegistry({
					...entry.options,
					resolveCredential: pinnedCredential(entry.lease),
					resolveObjectStorageCredential: entry.objectStorageLease
						? auxiliaryCredential(
								entry.lease.credentialRef,
								entry.objectStorageLease,
							)
						: missingAuxiliaryCredential,
					resolveStorageBoxPassword: logicalCredential(boxPasswords),
				});
				break;
			}
			case "hostinger": {
				const databasePasswords = new Map(entry.databasePasswordLeases);
				extras.push(...databasePasswords.values());
				registry = hostingerResolverRegistry({
					...entry.options,
					resolveCredential: pinnedCredential(entry.lease),
					resolveDatabasePassword: logicalCredential(databasePasswords),
				});
				break;
			}
			case "kubernetes": {
				const secrets = new Map(entry.secretDataLeases);
				extras.push(...secrets.values());
				registry = kubernetesResolverRegistry({
					...entry.options,
					resolveCredential: pinnedCredential(entry.lease),
					resolveSecretData: logicalCredential(secrets),
				});
				break;
			}
			case "netlify":
				registry = netlifyResolverRegistry({
					...entry.options,
					resolveCredential: pinnedCredential(entry.lease),
				});
				break;
			case "vercel": {
				const nativeOptions = {
					...entry.options,
					resolveCredential: pinnedCredential(entry.lease),
				};
				if (entry.options.call)
					nativeOptions.call = Object.freeze({ ...entry.options.call });
				registry = vercelResolverRegistry(nativeOptions);
				break;
			}
			case "railway": {
				const deploymentStore = entry.options.deploymentStore;
				if (
					entry.options.mutationJournal?.persistence !== "durable-cas" ||
					!deploymentStore ||
					deploymentStore.tenantId !== entry.lease.binding.tenantId
				)
					throw new Error(
						"production Railway requires a tenant-scoped durable deployment store and mutation journal",
					);
				registry = railwayResolverRegistry({
					...entry.options,
					deploymentStore: Object.freeze({
						...deploymentStore,
						actor: Object.freeze({ ...deploymentStore.actor }),
					}),
					resolveCredential: pinnedCredential(entry.lease),
				});
				break;
			}
			case "npm":
				registry = npmResolverRegistry({
					...entry.options,
					registry: Object.freeze({ ...entry.options.registry }),
					resolveCredential: pinnedCredential(entry.lease),
				});
				break;
			case "oci-registry": {
				const sources = entry.options.sourceRegistries ?? [];
				if (sources.some((source) => source.credentialRef !== undefined))
					throw new Error(
						"production OCI catalog pulls source registries anonymously or by same-host mount; a source pull credential needs its own enrolled catalog entry",
					);
				registry = ociRegistryResolverRegistry({
					...entry.options,
					registry: Object.freeze({ ...entry.options.registry }),
					sourceRegistries: Object.freeze(
						sources.map((source) => Object.freeze({ ...source })),
					),
					resolveCredential: pinnedCredential(entry.lease),
				});
				break;
			}
			case "github": {
				if (entry.deploymentOidcLease) extras.push(entry.deploymentOidcLease);
				const githubOptions = {
					...entry.options,
					api: Object.freeze({ ...entry.options.api }),
					resolveCredential: pinnedCredential(entry.lease),
				};
				registry = githubResolverRegistry(
					entry.deploymentOidcLease
						? {
								...githubOptions,
								resolveDeploymentOidcToken: auxiliaryCredential(
									entry.lease.credentialRef,
									entry.deploymentOidcLease,
								),
							}
						: githubOptions,
				);
				break;
			}
			case "neon":
				registry = createResolverRegistry([
					createNeonClaimableResolver({
						...entry.options,
						...claimableOptions(entry.options),
						deriveOperationKey: privateClaimableKey(entry.lease),
						secretResolver: Object.freeze({
							resolve: entry.options.secretResolver.resolve.bind(
								entry.options.secretResolver,
							),
						}),
						custody: Object.freeze({
							deposit: entry.options.custody.deposit.bind(
								entry.options.custody,
							),
						}),
						driver: Object.freeze({
							...entry.options.driver,
							provision: entry.options.driver.provision.bind(
								entry.options.driver,
							),
							observe: entry.options.driver.observe.bind(entry.options.driver),
						}),
					}),
				]);
				break;
			case "prisma":
				registry = createResolverRegistry([
					createPrismaClaimableResolver({
						...entry.options,
						...claimableOptions(entry.options),
						deriveOperationKey: privateClaimableKey(entry.lease),
						secretResolver: Object.freeze({
							resolve: entry.options.secretResolver.resolve.bind(
								entry.options.secretResolver,
							),
						}),
						custody: Object.freeze({
							deposit: entry.options.custody.deposit.bind(
								entry.options.custody,
							),
						}),
						driver: Object.freeze({
							...entry.options.driver,
							provision: entry.options.driver.provision.bind(
								entry.options.driver,
							),
							observe: entry.options.driver.observe.bind(entry.options.driver),
						}),
					}),
				]);
				break;
			case "upstash":
				registry = createResolverRegistry([
					createUpstashTemporaryRedisResolver({
						...entry.options,
						...claimableOptions(entry.options),
						deriveOperationKey: privateClaimableKey(entry.lease),
						secretResolver: Object.freeze({
							resolve: entry.options.secretResolver.resolve.bind(
								entry.options.secretResolver,
							),
						}),
						custody: Object.freeze({
							deposit: entry.options.custody.deposit.bind(
								entry.options.custody,
							),
						}),
						driver: Object.freeze({
							...entry.options.driver,
							provision: entry.options.driver.provision.bind(
								entry.options.driver,
							),
							observe: entry.options.driver.observe.bind(entry.options.driver),
						}),
					}),
				]);
				break;
		}
		const shipped = new Set(registry.list().map((item) => item.productId));
		registry = withExtraResolvers(
			nativeId,
			registry,
			pendingExtras,
			entry.providerId === "component",
		);
		// Keep the primary material snapshot captured above. Secondary credentials
		// have independent enrollment proofs and must share the approved account.
		for (const item of extras)
			if (
				item.binding.tenantId !== lease.binding.tenantId ||
				item.binding.providerId !== lease.binding.providerId ||
				item.binding.providerAccountId !== lease.binding.providerAccountId ||
				item.binding.nativeAccountRef !== lease.binding.nativeAccountRef
			)
				throw new Error(
					"secondary credential belongs to another provider account",
				);
		const operatingReader = entry.observeOperatingLiability;
		const lifecycleReader = entry.observeLifecycle;
		function nativeAlias(providerId: string) {
			if (providerId !== nativeId && providerId !== manifestId)
				throw new Error(
					"financial reader provider is outside the explicit catalog alias mapping",
				);
			return nativeId;
		}
		const composed = {
			prepareDesired(input: HostingDesiredInput) {
				if (!registry.get(input.productId))
					throw new Error(
						"hosting metadata compiler received an unregistered native product",
					);
				// Component products carry their own desired grammar (D6).
				return prepareHostingProviderDesired(
					shipped.has(input.productId) ? entry.providerId : "component",
					input,
				);
			},
			registry,
			transport:
				entry.transport ??
				createBoundedFetchTransport({ fetchImpl: globalThis.fetch }),
			credentialRef: lease.credentialRef,
			providerAccountId: lease.binding.providerAccountId,
			async observeOperatingLiability(
				input: Parameters<HostingOperatingLiabilityReader>[0],
			) {
				const normalized = {
					...input,
					node: { ...input.node, provider: nativeAlias(input.node.provider) },
				};
				const observed = await operatingReader(normalized);
				if (
					observed.liability.providerId !== nativeId ||
					observed.liability.providerAccountId !==
						lease.binding.providerAccountId
				)
					throw new Error(
						"native financial evidence belongs to another provider or account",
					);
				return {
					...observed,
					liability: { ...observed.liability, providerId: input.node.provider },
				};
			},
			async verifyCredentialScope(
				input: Parameters<
					ProductionResolverBinding["verifyCredentialScope"]
				>[0],
			) {
				if (input.providerId !== nativeId && input.providerId !== manifestId)
					throw new Error("provider scope is not an explicit catalog alias");
				const normalized = { ...input, providerId: nativeId };
				await lease.verifyCredentialScope(normalized);
				for (const item of extras)
					await item.verifyCredentialScope({
						...normalized,
						credentialRef: item.credentialRef,
					});
			},
		};
		if (lifecycleReader)
			Object.assign(composed, {
				async observeLifecycle(
					input: Parameters<HostingResourceLifecycleReader>[0],
				) {
					if (
						input.context.providerId !== nativeId ||
						input.context.providerAccountId !== lease.binding.providerAccountId
					)
						throw new Error(
							"lifecycle context is outside the native catalog scope",
						);
					const observed = await lifecycleReader({
						...input,
						node: { ...input.node, provider: nativeAlias(input.node.provider) },
					});
					if (
						observed.providerId !== nativeId ||
						observed.providerAccountId !== lease.binding.providerAccountId
					)
						throw new Error(
							"native lifecycle evidence belongs to another provider or account",
						);
					return observed;
				},
			});
		const binding = Object.freeze(composed);
		result.set(nativeId, binding);
		result.set(manifestId, binding);
	}
	const unmatched = [...pendingExtras.keys()].sort();
	if (unmatched.length > 0)
		throw new ResolverError(
			"RESOLVER_PRODUCT_UNSUPPORTED",
			`component resolvers for ${unmatched.join(", ")} have no verified catalog entry. Remediation: add a { providerId: "component", componentProviderId } entry with an enrolled credential lease for each`,
		);
	return result;
}

/** Group component resolvers by provider id, refusing anything not resolver-shaped. */
function groupExtraResolvers(
	resolvers: readonly ResourceResolver[],
): Map<string, ResourceResolver[]> {
	const grouped = new Map<string, ResourceResolver[]>();
	for (const resolver of resolvers) {
		// Shape check here; core's registry asserts the full resolver contract.
		createResolverRegistry([resolver]);
		const list = grouped.get(resolver.providerId) ?? [];
		list.push(resolver);
		grouped.set(resolver.providerId, list);
	}
	return grouped;
}

/** Join a provider's component resolvers to its shipped registry; never shadow. */
function withExtraResolvers(
	nativeId: string,
	registry: HostingResolverRegistry,
	pending: Map<string, ResourceResolver[]>,
	required: boolean,
): HostingResolverRegistry {
	const extras = pending.get(nativeId) ?? [];
	pending.delete(nativeId);
	if (extras.length === 0) {
		if (required)
			throw new ResolverError(
				"RESOLVER_PRODUCT_UNSUPPORTED",
				`component provider ${nativeId} has a catalog entry but no component resolvers. Remediation: pass its verified components through extraResolvers`,
			);
		return registry;
	}
	for (const extra of extras)
		if (registry.get(extra.productId))
			throw new ResolverError(
				"RESOLVER_PRODUCT_UNSUPPORTED",
				`component resolver for ${extra.productId} would shadow the shipped ${nativeId} resolver. Remediation: give the component its own product id`,
				extra.productId,
			);
	return createResolverRegistry([...registry.list(), ...extras]);
}

/**
 * Bind an external provider package's registry under the pinned credential,
 * refusing resolvers outside its declared delivery coverage (I14).
 */
function externalRegistry(
	providerId: ExternalHostingProviderId,
	create: ExternalRegistryEntry["createRegistry"],
	resolveCredential: (credentialRef: string) => Promise<string>,
): HostingResolverRegistry {
	if (!(create instanceof Function))
		throw new Error(
			`${providerId} catalog entry requires the package's exported resolver registry factory`,
		);
	const registry = create(resolveCredential);
	const coverage = PROVIDER_DELIVERY_COVERAGE.find(
		(row) => row.providerId === providerId,
	);
	const allowed = new Set(
		coverage?.realization === "resolver" ? coverage.resolvedProductIds : [],
	);
	for (const resolver of registry.list())
		if (resolver.providerId !== providerId || !allowed.has(resolver.productId))
			throw new ResolverError(
				"RESOLVER_PRODUCT_UNSUPPORTED",
				`${providerId} registry returned ${resolver.providerId}:${resolver.productId}, outside its declared delivery coverage. Remediation: bind the provider package's own <name>ResolverRegistry`,
				resolver.productId,
			);
	return registry;
}

// ── Resolver realizers for declared Camps (`@hobo/cd` conductor) ────────────
//
// A Camp whose declared `provider` is one of the artifact publication targets
// below is realized by that provider's shipped resolver: npm package versions
// (`@hobo/provider-npm`), OCI images by digest (`@hobo/provider-oci-registry`)
// and GitHub Pages sites (`@hobo/provider-github`). The Camp's labels bind
// *where* (registry, repository, branch, credential locator); the Freight
// binds *what* (its artifacts by digest, and per-release directives in its
// labels). Nothing here reads ambient credentials: the one locator the Camp
// declares is resolved through the host's CredentialResolver at call time,
// and no other locator is ever resolved for that Camp.

export const CATALOG_REALIZER_LABELS = Object.freeze({
	credentialRef: "hobo.cd/credential-ref",
	netlifyAccountId: "hobo.cd/netlify.account-id",
	netlifyAccountSlug: "hobo.cd/netlify.account-slug",
	netlifySiteId: "hobo.cd/netlify.site-id",
	/** Camp: `npmjs`, `github-packages` or a Verdaccio `https://` origin. */
	npmRegistry: "hobo.cd/npm.registry",
	/** Camp: `token` or `oidc-trusted-publishing`. */
	npmAuth: "hobo.cd/npm.auth",
	/** Camp or Freight (Camp wins): the dist-tag the Camp points at the version. */
	npmDistTag: "hobo.cd/npm.dist-tag",
	/** Camp: `required` refuses a package whose Freight carries no Sigstore bundle. */
	npmProvenance: "hobo.cd/npm.provenance",
	/** Camp: the registry host the Camp writes to (`ghcr.io`). */
	ociRegistry: "hobo.cd/oci.registry",
	/** Camp: the token realm a bearer challenge from that host may name. */
	ociAuthRealm: "hobo.cd/oci.auth-realm",
	/** Camp: the (non-secret) basic-auth user name paired with the credential. */
	ociUsername: "hobo.cd/oci.username",
	/** Camp and Freight (both apply): comma-separated tags for the digest. */
	ociTags: "hobo.cd/oci.tags",
	/**
	 * Freight (or Camp; Freight wins): a repository on the Camp's registry
	 * whose blobs an upload may cross-repository mount (the image's base, for
	 * example). A mount the registry or the credential declines is uploaded.
	 */
	ociMountFrom: "hobo.cd/oci.mount-from",
	/** Camp: `owner/repo` of the Pages site. */
	githubRepository: "hobo.cd/github.repository",
	/** Camp: the branch Pages builds from (branch publish mode). */
	githubPagesBranch: "hobo.cd/github.pages.branch",
	/** Camp: `/` or `/docs`. */
	githubPagesPath: "hobo.cd/github.pages.path",
	/** Freight: the commit message of the published branch commit. */
	githubCommitMessage: "hobo.cd/github.commit-message",
	/**
	 * Camp: `converge` (default) writes the Freight to the target; `observe`
	 * only re-reads it (resolver `read`, read-only credential scope) and
	 * reports it ready or not: a channel that qualifies what another Camp
	 * already published never writes.
	 */
	realizeMode: "hobo.cd/realize-mode",
} as const);

export const CATALOG_REALIZER_REFUSAL_CODES = Object.freeze([
	/** A Camp label or a Freight artifact does not bind a valid target: always blocks. */
	"catalog-binding-invalid",
	/** npm OIDC trusted publishing of a scoped package (the registry's exchange is unreachable through the transport guard). */
	"npm-oidc-scoped-unsupported",
	/** A provenance-required npm Camp and a Freight with no Sigstore bundle for the package. */
	"npm-provenance-bundle-missing",
] as const);
export type CatalogRealizerRefusalCode =
	(typeof CATALOG_REALIZER_REFUSAL_CODES)[number];

/**
 * A refusal of the catalog resolver realizer itself (before any resolver
 * runs), carrying its own typed code: a misdeclared Camp is never read as a
 * provider limit, and each provider limit is named exactly.
 */
export class CatalogRealizerError extends Error {
	readonly code: CatalogRealizerRefusalCode;
	constructor(code: CatalogRealizerRefusalCode, message: string) {
		super(message);
		this.name = "CatalogRealizerError";
		this.code = code;
	}
}

export type CatalogRealizeMode = "converge" | "observe";

export const GHCR_BLOB_REDIRECT_HOSTS = Object.freeze([
	"pkg-containers.githubusercontent.com",
] as const);

export const CATALOG_OCI_MAX_BLOB_BYTES = 2 * 1024 * 1024 * 1024;
export const CATALOG_OCI_CHUNK_BYTES = 32 * 1024 * 1024;
export const CATALOG_OCI_GHCR_CHUNK_BYTES = 4 * 1024 * 1024;

export function catalogOciChunkBytes(host: string): number {
	return host === "ghcr.io"
		? CATALOG_OCI_GHCR_CHUNK_BYTES
		: CATALOG_OCI_CHUNK_BYTES;
}

export const CATALOG_REALIZED_PRODUCTS = Object.freeze({
	netlify: NETLIFY_STATIC_DEPLOY_PRODUCT_ID,
	npm: NPM_PACKAGE_VERSION_PRODUCT_ID,
	"oci-registry": OCI_REGISTRY_IMAGE_PRODUCT_ID,
	github: GITHUB_PAGES_SITE_PRODUCT_ID,
} as const);

export type CatalogRealizedProviderId = keyof typeof CATALOG_REALIZED_PRODUCTS;

/** The realized provider a declared Camp `provider` names (native id or package name). */
export function catalogRealizedProvider(
	provider: string,
): CatalogRealizedProviderId | undefined {
	const ids: readonly CatalogRealizedProviderId[] = [
		"netlify",
		"npm",
		"oci-registry",
		"github",
	];
	return ids.find((id) => provider === id || provider === MANIFEST_IDS[id]);
}

/** The Freight a Set names, as the realizer reads it (`ArtifactKind` names without prefix). */
export type CatalogFreight = Readonly<{
	freightId: string;
	labels: Readonly<Record<string, string>>;
	artifacts: readonly Readonly<{
		name: string;
		kind: string;
		digest: string;
		coordinate: string;
	}>[];
}>;

export type CatalogCampBinding = Readonly<{
	providerId: CatalogRealizedProviderId;
	productId: string;
	credentialRef: string;
	/** `observe` Camps only read the target (`hobo.cd/realize-mode`). */
	mode: CatalogRealizeMode;
	registry: HostingResolverRegistry;
	/** One resolve request per Freight artifact this provider realizes. */
	requests(freight: CatalogFreight): readonly ResolveRequest[];
	materialize?(
		request: ResolveRequest,
	): Promise<Readonly<{ request: ResolveRequest; expectedDigest: string }>>;
	/**
	 * The transport the resolver calls through, given the realizer's
	 * transport and memory the realizer keeps for this Camp across passes.
	 */
	transport?(http: HttpTransport, memory: Set<string>): HttpTransport;
}>;

export type CatalogCampBindingDeps = Readonly<{
	mutationJournal?: NetlifyResolverOptions["mutationJournal"];
	/** The CD artifact store (`ArtifactStore.get`). */
	artifacts: { get(digest: string): Promise<Uint8Array | undefined> };
	/** The host CredentialResolver, for exactly the Camp's declared locator. */
	resolveCredential: (ref: string) => Promise<Readonly<Record<string, string>>>;
}>;

function bindingRefusal(campId: string, message: string): never {
	throw new CatalogRealizerError(
		"catalog-binding-invalid",
		`Camp ${campId}: ${message}. Remediation: declare the Camp's ${Object.values(
			CATALOG_REALIZER_LABELS,
		)
			.filter((label) => label.startsWith("hobo.cd/"))
			.join(", ")} labels as apps/cli/CD.md describes`,
	);
}

function logicalIdOf(value: string): string {
	const id = value
		.replace(/[^A-Za-z0-9._-]+/gu, "-")
		.replace(/^[^A-Za-z0-9]+/u, "")
		.slice(0, 128);
	return id === "" ? "artifact" : id;
}

function listOf(value: string | undefined): string[] {
	return (value ?? "")
		.split(",")
		.map((item) => item.trim())
		.filter((item) => item !== "");
}

function npmRegistryOf(campId: string, value: string): NpmRegistryBinding {
	if (value === "npmjs" || value === "github-packages") return { kind: value };
	if (value.startsWith("https://")) return { kind: "verdaccio", origin: value };
	return bindingRefusal(
		campId,
		`${CATALOG_REALIZER_LABELS.npmRegistry} must be npmjs, github-packages or an https:// origin`,
	);
}

/**
 * The resolver binding of one declared Camp, or `undefined` when its provider
 * is not realized by the catalog resolver realizer. A Camp missing a binding
 * label is refused (typed), never defaulted to another target.
 */
export function catalogCampBinding(
	camp: Readonly<{
		envType?: string;
		campId: string;
		provider: string;
		labels: Readonly<Record<string, string>>;
	}>,
	deps: CatalogCampBindingDeps,
): CatalogCampBinding | undefined {
	const providerId = catalogRealizedProvider(camp.provider);
	if (!providerId) return undefined;
	const productId = CATALOG_REALIZED_PRODUCTS[providerId];
	const L = CATALOG_REALIZER_LABELS;
	const label = (key: string) => {
		const value = camp.labels[key]?.trim();
		return value === undefined || value === "" ? undefined : value;
	};
	const required = (key: string) =>
		label(key) ?? bindingRefusal(camp.campId, `label ${key} is required`);
	const credentialRef = required(L.credentialRef);
	const declaredMode = label(L.realizeMode) ?? "converge";
	const mode = (["converge", "observe"] as const).find(
		(m) => m === declaredMode,
	);
	if (!mode)
		return bindingRefusal(
			camp.campId,
			`${L.realizeMode} must be converge or observe`,
		);
	// Only the declared locator: a request for any other is refused.
	const token = async (ref: string) => {
		if (ref !== credentialRef)
			throw new ResolverError(
				"RESOLVER_CREDENTIAL_MISSING",
				`Camp ${camp.campId} resolves only its declared credential locator`,
			);
		const material = await deps.resolveCredential(ref);
		const value = material.token ?? material.password ?? "";
		if (value === "")
			throw new ResolverError(
				"RESOLVER_CREDENTIAL_MISSING",
				`credential ${ref} resolved to no material for Camp ${camp.campId}`,
			);
		return value;
	};
	const request = (
		logicalId: string,
		desired: CoreJsonObject,
	): ResolveRequest => ({
		ref: {
			slot: "service",
			productId,
			logicalId: logicalIdOf(logicalId),
		},
		desired,
		credentialRef,
	});
	switch (providerId) {
		case "npm": {
			const registry = npmRegistryOf(camp.campId, required(L.npmRegistry));
			const declaredAuth = required(L.npmAuth);
			const auth = NPM_AUTH_MODES.find((mode) => mode === declaredAuth);
			if (!auth)
				bindingRefusal(
					camp.campId,
					`${L.npmAuth} must be one of ${NPM_AUTH_MODES.join(", ")}`,
				);
			const base = parseNpmRegistryBinding(registry).base;
			const provenanceRequired = label(L.npmProvenance) === "required";
			return Object.freeze({
				providerId,
				productId,
				credentialRef,
				mode,
				registry: npmResolverRegistry({
					registry,
					auth,
					resolveCredential: token,
					artifacts: deps.artifacts,
				}),
				requests(freight: CatalogFreight) {
					const distTag =
						label(L.npmDistTag) ?? freight.labels[L.npmDistTag]?.trim() ?? "";
					const out: ResolveRequest[] = [];
					for (const artifact of freight.artifacts) {
						if (artifact.kind !== "PACKAGE") continue;
						const at = artifact.name.lastIndexOf("@");
						if (at <= 0)
							bindingRefusal(
								camp.campId,
								`package artifact ${artifact.name} is not named <package>@<version>`,
							);
						const bundle = freight.artifacts.find(
							(other) => other.name === `${artifact.name}.sigstore`,
						);
						const packageName = artifact.name.slice(0, at);
						if (provenanceRequired && !bundle)
							throw new CatalogRealizerError(
								"npm-provenance-bundle-missing",
								`Camp ${camp.campId} requires npm provenance, and Freight ${freight.freightId} carries no Sigstore bundle for ${artifact.name}. Remediation: record the package's Sigstore provenance bundle (${artifact.name}.sigstore) in the Freight; HoBo never publishes a provenance-required package without one`,
							);
						out.push(
							request(`npm-${artifact.name}`, {
								registry: base,
								packageName,
								version: artifact.name.slice(at + 1),
								distTag,
								artifactDigest: artifact.digest,
								access: "public",
								...(bundle ? { provenanceDigest: bundle.digest } : undefined),
							}),
						);
					}
					return out;
				},
			});
		}
		case "oci-registry": {
			const host = required(L.ociRegistry);
			const mountFrom = label(L.ociMountFrom);
			const realm = label(L.ociAuthRealm);
			const username = label(L.ociUsername);
			const endpoint = {
				host,
				...(realm ? { authRealms: [realm] } : undefined),
				...(host === "ghcr.io"
					? { blobRedirectHosts: [...GHCR_BLOB_REDIRECT_HOSTS] }
					: undefined),
			};
			return Object.freeze({
				providerId,
				productId,
				credentialRef,
				mode,
				registry: ociRegistryResolverRegistry({
					registry: endpoint,
					sourceRegistries: [],
					artifactStore: deps.artifacts,
					// Layers are binary: the realizer runs on a byte transport
					// (`transport` below) and moves blobs up to the bound from the
					// artifact store, in chunks past CATALOG_OCI_CHUNK_BYTES.
					transportBodyEncoding: "latin1",
					maxBlobBytes: CATALOG_OCI_MAX_BLOB_BYTES,
					chunkBytes: catalogOciChunkBytes(host),
					monolithicBytes: CATALOG_OCI_CHUNK_BYTES,
					resolveCredential: async (ref: string) => {
						const secret = await token(ref);
						return username
							? { kind: "basic" as const, username, password: secret }
							: { kind: "bearer" as const, token: secret };
					},
				}),
				transport: (http: HttpTransport) => ociLatin1Transport(http),
				requests(freight: CatalogFreight) {
					const tags = [
						...new Set([
							...listOf(freight.labels[L.ociTags]),
							...listOf(label(L.ociTags)),
						]),
					];
					const from = freight.labels[L.ociMountFrom]?.trim() || mountFrom;
					const out: ResolveRequest[] = [];
					for (const artifact of freight.artifacts) {
						if (artifact.kind !== "OCI_IMAGE") continue;
						const match =
							/^(?<host>[^/\s]+)\/(?<repo>[^\s@]+)@(?<digest>sha256:[0-9a-f]{64})$/u.exec(
								artifact.coordinate,
							);
						const groups = match?.groups;
						if (!groups || groups.digest !== artifact.digest)
							bindingRefusal(
								camp.campId,
								`image ${artifact.name} has no <host>/<repository>@<digest> coordinate for ${artifact.digest}`,
							);
						if (groups.host !== host)
							bindingRefusal(
								camp.campId,
								`image ${artifact.name} is on ${groups.host ?? ""}, not the Camp's registry ${host}`,
							);
						const repository = groups.repo ?? "";
						out.push(
							request(`oci-${artifact.name}`, {
								registry: host,
								repository,
								digest: artifact.digest,
								tags,
								// Promote, never rebuild (I1): the content is the
								// Freight's, by digest: already at the target, or pushed
								// byte for byte from the HoBo artifact store (manifest,
								// config and layers, each verified against its digest).
								// Nothing is rebuilt or substituted; an absent blob is
								// refused.
								copyReferrers: false,
								...(from && from !== repository
									? { sourceRegistry: host, sourceRepository: from }
									: undefined),
							}),
						);
					}
					return out;
				},
			});
		}
		case "netlify": {
			if (camp.envType !== "candidate")
				return bindingRefusal(
					camp.campId,
					"Netlify draft deployments require a candidate Camp",
				);
			const siteId = required(L.netlifySiteId);
			if (!/^owner:\/\/[A-Za-z0-9_-]+$/.test(credentialRef))
				return bindingRefusal(
					camp.campId,
					"Netlify requires a named owner credential",
				);
			const accountId = required(L.netlifyAccountId);
			const scopedRef = `hobo-secret://netlify/${encodeURIComponent(accountId)}`;
			const registry = netlifyResolverRegistry({
				accountId,
				accountSlug: required(L.netlifyAccountSlug),
				resolveCredential: async (ref) => {
					if (ref !== scopedRef)
						throw new ResolverError(
							"RESOLVER_CREDENTIAL_MISSING",
							"Netlify requested a credential outside the Camp account",
						);
					return token(credentialRef);
				},
				...(deps.mutationJournal && { mutationJournal: deps.mutationJournal }),
			});
			return Object.freeze({
				providerId,
				productId,
				credentialRef,
				mode,
				registry,
				requests(freight: CatalogFreight) {
					const trees = freight.artifacts.filter(
						(a) => a.kind === "STATIC_ASSETS",
					);
					if (trees.length > 1)
						return bindingRefusal(
							camp.campId,
							"choose a single static-site tree per Netlify site",
						);
					return trees.map((tree) =>
						request(`netlify-${siteId}`, {
							siteId,
							artifactDigest: tree.digest,
							operationId: freight.freightId,
						}),
					);
				},
				async materialize(input: ResolveRequest) {
					const digest = input.desired.artifactDigest;
					if (!isJsonString(digest) || !/^sha256:[a-f0-9]{64}$/.test(digest))
						return bindingRefusal(
							camp.campId,
							"a SHA-256 tree digest is required",
						);
					const index = await deps.artifacts.get(digest);
					if (!index)
						return bindingRefusal(
							camp.campId,
							"the static-site index is missing",
						);
					const tree = parseStaticSiteTree(index, digest);
					if (
						!tree.files.length ||
						tree.files.length > 256 ||
						tree.totalBytes > 1048576
					)
						return bindingRefusal(
							camp.campId,
							"Netlify previews accept 1 to 256 files totaling at most one MiB",
						);
					const read = (key: string) => deps.artifacts.get(key);
					const site = await loadSiteContent(tree, read);
					const contents = new Map<string, string>();
					const decoder = new TextDecoder("utf-8", {
						fatal: true,
						ignoreBOM: true,
					});
					for (const blob of site.blobs) {
						const bytes = await readSiteBlob(blob, read);
						try {
							contents.set(`/${blob.path}`, decoder.decode(bytes));
						} catch {
							return bindingRefusal(
								camp.campId,
								"Netlify previews require UTF-8 text files",
							);
						}
					}
					const operationId = input.desired.operationId;
					if (!isJsonString(operationId) || !operationId)
						return bindingRefusal(camp.campId, "The Freight id is required");
					const files = Object.fromEntries(contents);
					const expectedDigest = `sha256:${createHash("sha256").update(JSON.stringify(files)).digest("hex")}`;
					return {
						request: {
							...input,
							credentialRef: scopedRef,
							desired: { siteId, files, operationId },
						},
						expectedDigest,
					};
				},
			});
		}
		case "github": {
			const repository = required(L.githubRepository);
			const [owner, repo, extra] = repository.split("/");
			if (!owner || !repo || extra !== undefined)
				bindingRefusal(camp.campId, `${L.githubRepository} must be owner/repo`);
			const branch = required(L.githubPagesBranch);
			const path = label(L.githubPagesPath) ?? "/";
			return Object.freeze({
				providerId,
				productId,
				credentialRef,
				mode,
				registry: githubResolverRegistry({
					api: { kind: "github.com" },
					resolveCredential: token,
					artifacts: deps.artifacts,
				}),
				transport: gitBlobDedupeTransport,
				requests(freight: CatalogFreight) {
					const message = freight.labels[L.githubCommitMessage]?.trim();
					return freight.artifacts
						.filter((artifact) => artifact.kind === "STATIC_ASSETS")
						.map((artifact) =>
							request(`pages-${owner}-${repo}`, {
								owner,
								repo,
								publishMode: "branch",
								branch,
								path,
								artifactDigest: artifact.digest,
								...(message ? { commitMessage: message } : undefined),
							}),
						);
				},
			});
		}
	}
}

const GIT_BLOBS_PATH =
	/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/git\/blobs$/u;

/** The git blob id of `bytes` (what GitHub names a blob by). */
function gitBlobSha(bytes: Uint8Array): string {
	return createHash("sha1")
		.update(`blob ${bytes.byteLength}\0`)
		.update(bytes)
		.digest("hex");
}

/**
 * A blob upload GitHub already holds is never repeated. Blob creation counts
 * against GitHub's content-creation secondary limit (80 per minute): a pass
 * the limit interrupted, or a later pass before the branch head moved, would
 * otherwise re-POST every blob not on the observed head. `memory` holds the
 * blob ids GitHub acknowledged across the realizer's passes for this Camp;
 * any other blob is looked up first (a read, outside that limit) and posted
 * only when GitHub does not hold it. Blobs are content-addressed, so the
 * acknowledgement this returns names exactly the bytes the upload carried.
 */
export function gitBlobDedupeTransport(
	inner: HttpTransport,
	memory: Set<string>,
): HttpTransport {
	return async (request) => {
		if (
			request.method !== "POST" ||
			!GIT_BLOBS_PATH.test(request.url) ||
			request.body === undefined
		)
			return inner(request);
		const body = parseJsonObject(request.body);
		if (!isJsonString(body.content) || body.encoding !== "base64")
			return inner(request);
		const sha = gitBlobSha(Buffer.from(body.content, "base64"));
		const held = () => ({
			status: 201,
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ sha, url: `${request.url}/${sha}` }),
		});
		if (memory.has(sha)) return held();
		const { body: _body, ...rest } = request;
		const seen = await inner({
			...rest,
			method: "GET",
			url: `${request.url}/${sha}`,
		});
		if (seen.status === 200) {
			memory.add(sha);
			return held();
		}
		const sent = await inner(request);
		if (sent.status === 201) memory.add(sha);
		return sent;
	};
}
