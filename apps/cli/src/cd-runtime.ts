import { sourceAdapterFactories } from "@hobo/cd-source-adapters";
/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion -- SAFETY: config files and CLI flags read here are untrusted JSON narrowed before use; @hobo/cd-kube-fleet parses each realizer record itself. */

import { create } from "@bufbuild/protobuf";
import { canonicalManifestHash } from "@hobo/bindles";
import type { CdIssuerSigningKey } from "@hobo/cd";
import {
	ArtifactKind,
	type CampId,
	type CampMembers,
	type CampReconciler,
	type CampTopology,
	type CdContext,
	type CredentialResolver,
	type DeliveryFleet,
	DeltaRecordSchema,
	type DesiredStateReader,
	type FreightId,
	FreightOrigin,
	type FreightRecord,
	type FreightSourceRecord,
	type Outcome,
	type RealizeInput,
	type Realizer,
	type ReasonRecord,
	ReasonRecordSchema,
	type ReasonStructuredDetail,
	type ReconcileObservationRecord,
	ReconcileObservationRecordSchema,
	type ReconcilerId,
	ReconcilerMode,
	ReconcileStatus,
	ResourceObservationSchema,
	type SetResolver,
	type TelemetrySink,
	type TopologyReader,
} from "@hobo/cd-core";
import { createCdBaselinePack } from "@hobo/cd-core/authz";
import {
	artifactStoreConfig,
	type CdComposeConfig,
	type CdHostInputs,
	type ComposedContinuousDelivery,
	composeContinuousDelivery,
	conductorFor,
	createJournalRailCatalog,
	createJournalRailEventReader,
	createSimulatedRealizer,
	defaultCdAdapters,
	defaultCdFactories,
	type FanoutCostAuthority,
	parseCdComposeConfig,
	unconfiguredSuites,
} from "@hobo/cd-core/compose";
import { createPlacementEngine } from "@hobo/cd-core/placement";
import {
	createHookRunner,
	createPromotionService,
	deltaIdFor,
	diffResolvedSets,
} from "@hobo/cd-core/promotion";
import { createDriftPolicy } from "@hobo/cd-core/reconcile";
import { definitionDigest } from "@hobo/cd-core/sources";
import { artifactRegistryVerifiers } from "@hobo/cd-package-registries/artifacts";
import { registrySources } from "@hobo/cd-package-registries/sources";
import {
	ociStructuredScopePayload,
	releaseDiagnostics,
	releaseFreightRefusalOf,
	releaseFreightStructuredFromFields,
} from "@hobo/cd-release";
import { readS3ArtifactSelection } from "@hobo/cd-s3";
import {
	RUNNER_FLEET_BINDLE,
	RUNNER_HOST_PRODUCT_ID,
	type RunnerHostPorts,
	runnerFleetDeclaration,
	runnerHostIdForCamp,
	runnerHostRealizationParameters,
} from "@hobo/ci-gh-actions/runner-host";
import { GithubPagesRefusal } from "@hobo/cloud-github";
import { OciRegistryRefusal } from "@hobo/cloud-oci-registry";
import type { YardDeployment } from "@hobo/commands";
import type { PolicyPack } from "@hobo/contracts";
import {
	createRegistryFromProviders,
	createResolvedDeploymentSet,
	type PlannerRegistry,
	type RegistrableProvider,
	type ResolvedDeploymentSet,
} from "@hobo/control-plane";
import {
	type JsonObject as CdJsonObject,
	createBoundedFetchTransport,
	type DurableEventStore,
	type HttpTransport,
	type PrincipalRef,
	ResolverError,
} from "@hobo/core";
import { GITHUB_APP_CREDENTIAL_SCHEME } from "@hobo/secrets-locators/github-app";
import type { Yard } from "@hobo/yards";
import { agentRealizer } from "./cd-agent.js";
import {
	createRunnerHostVerifySuite,
	withRunnerHostHealthIngest,
} from "./cd-agent-runner-host.js";
import {
	declaredRailCatalog,
	loadDeclaredRails,
	memoizedImporter,
} from "./cd-declared-rails.js";
import { defaultModuleImporter } from "./cd-delivery-module.js";
import type { CdDeployHost } from "./cd-deploy.js";
import {
	type CdSecretReader,
	type CdStoreOpener,
	openCdStore,
} from "./cd-store.js";
import { injectedCdSvidIssuer, ownerCdSvidIssuer } from "./cd-svid-issuer.js";
import {
	loadTopologyFiles,
	mergeTopologyReaders,
	staticTopologyReader,
	TopologyConflictError,
	yardTopology,
} from "./cd-topology.js";
import {
	OWNER_CREDENTIAL_SCHEME,
	OwnerCredentialUnavailable,
} from "./owner-store-session.js";
import {
	CATALOG_REALIZED_PRODUCTS,
	type CatalogCampBinding,
	type CatalogFreight,
	CatalogRealizerError,
	catalogCampBinding,
	catalogRealizedProvider,
} from "./provider-hosting-catalog.js";

export { CD_SVID_SIGNING_KEY } from "./cd-svid-issuer.js";

export type CdRuntimeOptions = Readonly<{
	env: Readonly<Record<string, string | undefined>>;

	home: string;
	cwd: string;

	simulate: boolean;
	publicOrigin?: string;
	openSigningKey?: (origin: string) => Promise<CdIssuerSigningKey>;
	now?: () => number;
	principal?: PrincipalRef;

	store?: DurableEventStore;
	openStore?: CdStoreOpener;

	readSecret?: CdSecretReader;
	yards?: readonly Yard[];

	topologyFiles?: readonly string[];

	topology?: readonly TopologyReader[];
	http?: HttpTransport;
	verificationHttp?: HttpTransport;
	probeHttp?: HttpTransport;
	credentials?: CredentialResolver;
	registry?: PlannerRegistry;
	realizers?: CdHostInputs["realizers"];
	routing?: CdHostInputs["routing"];
	gate?: Partial<CdHostInputs["gate"]>;
	policyPack?: PolicyPack;
	resolvePack?: CdHostInputs["resolvePack"];
	packs?: CdHostInputs["packs"];

	fanoutCost?: FanoutCostAuthority;
	trustPolicy?: CdJsonObject;
	readCiEvents?: Parameters<
		typeof composeContinuousDelivery
	>[0]["readCiEvents"];
	readCiArtifact?: Parameters<
		typeof composeContinuousDelivery
	>[0]["readCiArtifact"];

	runnerHost?: RunnerHostPorts;

	sleep?: (ms: number) => Promise<void>;

	onRunnerHostIngestError?: (error: Error) => void;
	fleet?: DeliveryFleet;
	members?: CampMembers;
}>;

export type CdRuntime = Readonly<{
	cd: ComposedContinuousDelivery;
	config: CdComposeConfig;
	publicOrigin?: string;
	issuerKeyId?: string;
	issuerReady?: () => boolean;
	ctx: CdContext;
	host: CdDeployHost;
	store: DurableEventStore;
	conductor(campIds: readonly CampId[], holderId?: string): CampReconciler;
	maintainJournal?: () => Promise<void>;
	close(): Promise<void>;
}>;

export function cdPrincipal(
	env: Readonly<Record<string, string | undefined>>,
): PrincipalRef {
	const agent = env.HOBO_AGENT_ID?.trim();
	if (agent) return { kind: "agent", id: agent };
	const user = env.HOBO_USER?.trim() || env.USER?.trim() || "local-operator";
	return { kind: "user", id: user };
}

export function envCredentials(
	env: Readonly<Record<string, string | undefined>>,
): CredentialResolver {
	return {
		async resolve(ref: string) {
			const name = ref.startsWith("env://")
				? ref.slice("env://".length)
				: undefined;
			const value = name ? env[name] : undefined;
			if (name === undefined || value === undefined || value === "")
				throw new Error(
					`credential ${ref} is not resolvable on this host (use env://<NAME>)`,
				);
			return { token: value };
		},
	};
}

export function hostCredentials(): CredentialResolver {
	return {
		async resolve(ref: string) {
			throw new OwnerCredentialUnavailable(
				ref,
				ref.startsWith(OWNER_CREDENTIAL_SCHEME) ||
					ref.startsWith(GITHUB_APP_CREDENTIAL_SCHEME)
					? "no-session"
					: ref.startsWith("env:")
						? "environment-ref"
						: "unsupported-ref",
			);
		},
	};
}

export const DISABLED_TELEMETRY: TelemetrySink = Object.freeze({
	spans: async () => {},
	metrics: async () => {},
});

function refusal(code: string, message: string, remediation: string) {
	return {
		ok: false as const,
		reasons: [create(ReasonRecordSchema, { code, message, remediation })],
	};
}

export async function openCdRuntime(
	options: CdRuntimeOptions,
): Promise<Outcome<CdRuntime>> {
	let publicOrigin: string | undefined;
	if (options.publicOrigin !== undefined) {
		try {
			const origin = new URL(options.publicOrigin);
			if (
				origin.protocol !== "https:" ||
				origin.username ||
				origin.password ||
				origin.pathname !== "/" ||
				origin.search ||
				origin.hash
			)
				throw new Error("invalid public origin");
			publicOrigin = origin.origin;
		} catch {
			return refusal(
				"cd-public-origin-invalid",
				"the CD public origin must be an HTTPS origin without credentials, path, query, or fragment",
				"Configure the public HTTPS origin of the CD service before starting a public listener.",
			);
		}
	}
	if (options.openSigningKey && publicOrigin === undefined)
		return refusal(
			"cd-public-origin-invalid",
			"an injected CD signing authority requires a public HTTPS origin",
			"Configure the public HTTPS origin before opening the signing authority.",
		);
	const parsed = parseCdComposeConfig({
		readArtifactBackend: readS3ArtifactSelection,
		env: options.env,
		home: options.home,
		simulate: options.simulate,
	});
	if (!parsed.ok) return parsed;
	const config = parsed.value;
	let agentIssuer: Awaited<ReturnType<typeof ownerCdSvidIssuer>> | undefined;
	if (publicOrigin !== undefined) {
		try {
			if (options.openSigningKey) {
				const key = await options.openSigningKey(publicOrigin);
				agentIssuer = injectedCdSvidIssuer(key, publicOrigin);
			} else {
				if (!options.readSecret) throw new Error("CD owner store unavailable");
				agentIssuer = await ownerCdSvidIssuer(options.readSecret, publicOrigin);
			}
		} catch {
			return refusal(
				"cd-svid-issuer-unavailable",
				"the CD public service cannot load its owner-managed signing key",
				"Complete the HoBo owner setup and provision the CD signing key in the owner store before starting the public service.",
			);
		}
	}
	let retained = false;
	let opened: Awaited<ReturnType<CdStoreOpener>> | undefined;
	const openStore: CdStoreOpener = async (selection, clock, readSecret) => {
		opened = await (options.openStore ?? openCdStore)(
			selection,
			clock,
			readSecret,
		);
		return opened;
	};
	try {
		const result = await openComposedCdRuntime(
			{ ...options, openStore },
			config,
			publicOrigin,
			agentIssuer,
		);
		retained = result.ok;
		return result;
	} catch {
		return refusal(
			"cd-runtime-unavailable",
			"The CD runtime could not be composed.",
			"Check the CD configuration and its service dependencies before retrying.",
		);
	} finally {
		if (!retained) {
			try {
				await closeCdStore(opened);
			} finally {
				agentIssuer?.close();
			}
		}
	}
}

async function openComposedCdRuntime(
	options: CdRuntimeOptions,
	config: CdComposeConfig,
	publicOrigin: string | undefined,
	agentIssuer: Awaited<ReturnType<typeof ownerCdSvidIssuer>> | undefined,
): Promise<Outcome<CdRuntime>> {
	const files = options.topologyFiles ?? [];

	const importModule = memoizedImporter(defaultModuleImporter);
	const declared =
		files.length === 0
			? ({ ok: true, value: [] } as const)
			: await loadTopologyFiles(files, {
					cwd: options.cwd,
					stationId: config.stationId,
					importModule,
				});
	if (!declared.ok) {
		const message = {
			"cd-topology-unreadable": "A CD topology file could not be read.",
			"cd-topology-invalid": "A CD topology declaration is invalid.",
			"cd-topology-station-mismatch":
				"A CD topology Camp belongs to another Station.",
		}[declared.code];
		return refusal(declared.code, message, declared.remediation);
	}
	const declaredRails =
		files.length === 0
			? ({ ok: true, value: [] } as const)
			: await loadDeclaredRails(files, {
					cwd: options.cwd,
					stationId: config.stationId,
					importModule,
				});
	if (!declaredRails.ok)
		return refusal(
			declaredRails.code,
			"A CD Rail declaration could not be read or validated.",
			declaredRails.remediation,
		);
	let declaredTopology: TopologyReader;
	try {
		declaredTopology = staticTopologyReader([
			...yardTopology(options.yards ?? [], config.stationId),
			...declared.value,
		]);
	} catch (error) {
		if (error instanceof TopologyConflictError)
			return refusal(
				error.code,
				"A CD Camp is declared by more than one topology source.",
				error.remediation,
			);
		throw error;
	}
	const now = options.now ?? (() => Date.now());
	const principal = options.principal ?? cdPrincipal(options.env);
	let opened: Awaited<ReturnType<CdStoreOpener>> | undefined;
	let store = options.store;
	if (!store) {
		try {
			opened = await (options.openStore ?? openCdStore)(
				config.store,
				{ now },
				options.readSecret,
			);
		} catch {
			return refusal(
				"cd-store-unavailable",
				"The CD journal store could not be opened.",
				config.store.backend === "postgres-fleet"
					? "Keep each member's connection string in the secret store (entry HOBO_CD_POSTGRES_URL_<ID>), give the runtime access to the store, and check that a majority of members and witnesses are reachable on PostgreSQL 16 or later."
					: config.store.backend === "postgres"
						? "Check HOBO_CD_POSTGRES_URL reachability and that the server is PostgreSQL 16 or later."
						: "Check that HOBO_HOME is writable (or set HOBO_CD_SQLITE_PATH).",
			);
		}
		store = opened.store;
	}
	const base = { store, tenant: config.tenant, now };
	const http =
		options.http ??
		createBoundedFetchTransport({ fetchImpl: globalThis.fetch });
	const credentials = options.credentials ?? hostCredentials();
	const kube = await openKubeFleet({
		env: options.env,
		cwd: options.cwd,
		http,
		credentials,
		now,
	});
	if (kube && !kube.ok) {
		return kube;
	}
	const topology = mergeTopologyReaders([
		declaredTopology,
		...(kube?.value.topology ? [kube.value.topology] : []),
		...(options.topology ?? []),
	]);
	const rails = declaredRailCatalog(
		createJournalRailCatalog({ store }),
		declaredRails.value,
	);
	if (!rails.ok) {
		return {
			ok: false,
			reasons: rails.reasons.map((reason) =>
				create(ReasonRecordSchema, {
					code: reason.code,
					message: "The CD topology declares conflicting Rails.",
					remediation: reason.remediation,
				}),
			),
		};
	}
	const railCatalog = rails.value;
	const policyPack = options.policyPack ?? createCdBaselinePack();
	const resolvePack = options.resolvePack ?? (async () => policyPack);

	const catalogCamps = (await declaredTopology.camps()).filter(
		(camp) => catalogRealizedProvider(camp.provider) !== undefined,
	);

	if (
		!config.simulate &&
		catalogCamps.length > 0 &&
		kube?.value.realizer &&
		!options.realizers?.conductor
	) {
		return refusal(
			"cd-conductor-conflict",
			"Publication Camps and a Kubernetes fleet both need the conductor realizer.",
			"Open publication Camps (--yard) and the Kubernetes fleet (HOBO_CD_KUBE_*) in separate hobo deploy runs, or compose one conductor through options.realizers.",
		);
	}
	const realizers: CdHostInputs["realizers"] = {
		...(!config.simulate && catalogCamps.length > 0
			? {
					conductor: (scope: ComposedContinuousDelivery["scope"]) =>
						createCatalogResolverRealizer({
							topology,
							freight: (id) => scope.freight.get(id),
							artifacts: scope.artifacts,
							http,
							credentials,
							now,
						}),
				}
			: undefined),
		...(config.simulate
			? { conductor: () => createSimulatedRealizer() }
			: undefined),
		...(kube?.value.realizer ? { conductor: kube.value.realizer } : undefined),
		...options.realizers,
	};

	const plannerProviders = [
		...catalogPlannerProviders(catalogCamps),
		...runnerHostPlannerProviders(await declaredTopology.camps()),
	];
	const registry =
		options.registry ??
		(plannerProviders.length > 0
			? createRegistryFromProviders(plannerProviders)
			: undefined);

	const sourceBound = new WeakMap<object, `sha256:${string}`>();
	const host: CdHostInputs = {
		store,
		railCatalog,
		resolvePack,
		packs: options.packs ?? (async () => []),
		realizers,
		...(options.routing ? { routing: options.routing } : undefined),
		planning: {
			registry: registry ?? emptyRegistry(),

			declarationDigest: (declaration) =>
				sourceBound.get(declaration) ?? canonicalManifestHash(declaration),
			async declaration(freight: FreightRecord) {
				const bytes = await cd.artifacts.get(
					freight.manifest?.declarationHash as `sha256:${string}`,
				);
				const { parseManifest } = await import("@hobo/bindles");
				if (bytes)
					return parseManifest(JSON.parse(new TextDecoder().decode(bytes)));
				const declared = sourceDeclaredBindle(freight, await cd.sources.list());
				if (!declared) return undefined;
				const declaration = parseManifest(declared.declaration);
				sourceBound.set(declaration, declared.digest);
				return declaration;
			},
			async camp(campId: CampId) {
				const camp = await topology.camp(campId);
				if (!camp) return undefined;
				return {
					environment: camp.envType,
					config: camp.regions[0] ? { region: camp.regions[0] } : {},
				};
			},
		},
		gate: {
			contracts: async () => ({ deployed: [], candidate: [] }),
			subject: async () => ({ classifications: [], residency: [] }),
			...options.gate,
		},
	};

	const factories = withRunnerHostHealthIngest(
		{
			...defaultCdFactories,
			...sourceAdapterFactories,
			createPlacementEngine: (deps) =>
				createPlacementEngine({
					...deps,
					approvedProviders: (stationId) =>
						railCatalog.approvedProviders(stationId),
				}),
			createPromotionService: (deps) => {
				const runner = createHookRunner(deps);
				return createPromotionService({
					...deps,
					hooks: {
						async run(request, ctx) {
							return runner.run(
								{
									...request,
									hooks: request.hooks.filter(
										(hook) => hook.ref !== "relay:finalize-promotion",
									),
								},
								ctx,
							);
						},
					},
				});
			},
		},
		options.onRunnerHostIngestError ?? reportRunnerHostIngestError,
	);
	const fanoutCost = options.fanoutCost;
	const adapters = defaultCdAdapters(host);
	const cd = composeContinuousDelivery({
		base,
		factories,
		adapters: {
			registrySources,
			...adapters,
			diagnostics: releaseDiagnostics,

			resolver: (scope) =>
				withRunnerHostRealization(adapters.resolver(scope), scope.desired),

			suites: (scope) =>
				createRunnerHostVerifySuite({
					desired: scope.desired,
					inventory: scope.inventory,
					otherwise: adapters.suites?.(scope) ?? unconfiguredSuites(),
				}),

			...(fanoutCost !== undefined
				? { fanoutCost: () => fanoutCost }
				: undefined),
		},
		http,
		verificationHttp: options.verificationHttp ?? http,
		...(options.probeHttp ? { probeHttp: options.probeHttp } : undefined),
		credentials,
		artifactRegistries: artifactRegistryVerifiers,
		artifactStore: artifactStoreConfig(config.artifacts, {
			credentials,
			http,
			now,
		}),
		trustPolicy: options.trustPolicy ?? {},
		policyPack,
		topology,
		...(options.fleet !== undefined ? { fleet: options.fleet } : undefined),
		...(options.members !== undefined
			? { members: options.members }
			: undefined),
		railCatalog,
		...(publicOrigin === undefined ? undefined : { publicOrigin }),
		...(agentIssuer === undefined
			? undefined
			: { agentIssuer: agentIssuer.issuer }),
		readRailEvents: createJournalRailEventReader({ store }),
		...(options.readCiEvents
			? { readCiEvents: options.readCiEvents }
			: undefined),
		...(options.readCiArtifact
			? { readCiArtifact: options.readCiArtifact }
			: undefined),

		...(config.telemetryEndpoint
			? { telemetryEndpoint: config.telemetryEndpoint }
			: { telemetry: DISABLED_TELEMETRY }),
	});
	const ctx: CdContext = { tenant: config.tenant, principal, now };
	const conductor = (
		campIds: readonly CampId[],
		holderId = `hobo-cli:${process.pid}`,
	) => conductorFor(cd, { campIds, holderId });
	return {
		ok: true,
		value: Object.freeze({
			cd,
			config,
			...(publicOrigin === undefined ? undefined : { publicOrigin }),
			...(agentIssuer === undefined
				? undefined
				: {
						issuerKeyId: agentIssuer.issuer.activeKeyId,
						issuerReady: () => {
							try {
								return agentIssuer.issuer.kms.hasKey(
									agentIssuer.issuer.activeKeyId,
								);
							} catch {
								return false;
							}
						},
					}),
			ctx,
			store,
			conductor,
			host: {
				cd,
				ctx,
				cwd: options.cwd,
				simulated: config.simulate,
				conductor: (campIds) => conductor(campIds),
				runAgent: async ({ flags }) => {
					const kubeRealizer = kube?.value.realizer;
					const chosen = await agentRealizer({
						simulate: config.simulate,
						env: options.env,
						cwd: options.cwd,
						now,
						campIds: campsOf(flags),
						simulated: createSimulatedRealizer,
						kube: kubeRealizer ? () => kubeRealizer(cd.scope) : undefined,
						runnerHost: options.runnerHost,
						sleep: options.sleep,
					});
					if (!chosen.ok) return chosen;
					const realizer = chosen.value;
					return runAgentProcess({
						flags,
						cwd: options.cwd,
						realizer,
						store,
						tenant: config.tenant,
						now,
						http,
						env: options.env,
					});
				},
			},
			...(opened?.maintain !== undefined
				? { maintainJournal: opened.maintain }
				: undefined),
			close: async () => {
				try {
					agentIssuer?.close();
				} finally {
					await closeCdStore(opened);
				}
			},
		}),
	};
}

async function closeCdStore(
	opened: Awaited<ReturnType<CdStoreOpener>> | undefined,
): Promise<void> {
	try {
		await opened?.close();
	} catch {
		throw new Error("CD journal cleanup failed");
	}
}

function reportRunnerHostIngestError(error: Error): void {
	process.stderr.write(
		`${JSON.stringify({
			level: "warn",
			event: "hobo_cd_runner_host_ingest_failed",
			message: error.message,
		})}\n`,
	);
}

function emptyRegistry(): PlannerRegistry {
	return createRegistryFromProviders([]);
}

export function stationOriginOf(feedUrl: string): string {
	try {
		const url = new URL(feedUrl);
		if (
			(url.pathname === "/v1/cd/" || url.pathname === "/v1/cd") &&
			!url.search &&
			!url.hash
		)
			return url.origin;
	} catch {
		// Unparsable: the transport refuses it with its own reason.
	}
	return feedUrl;
}

export function catalogPlannerProviders(
	camps: readonly CampTopology[],
): RegistrableProvider[] {
	const byProvider = new Map<string, Set<string>>();
	for (const camp of camps) {
		const id = catalogRealizedProvider(camp.provider);
		if (!id) continue;
		const regions = byProvider.get(id) ?? new Set<string>();
		for (const region of camp.regions) regions.add(region);
		byProvider.set(id, regions);
	}
	return [...byProvider.entries()]
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([id, regions]) => {
			// SAFETY: keys come from catalogRealizedProvider above.
			const port =
				CATALOG_REALIZED_PRODUCTS[id as keyof typeof CATALOG_REALIZED_PRODUCTS];
			return {
				id,
				regions: [...regions].sort(),
				capabilities: [
					{
						port,
						satisfies(request) {
							if (request.port !== port) return { kind: "none" };
							return (request.features ?? []).length === 0
								? { kind: "full" }
								: { kind: "partial", missing: [...(request.features ?? [])] };
						},
						estimateCost() {
							return {
								marginalPrice: "0",
								sku: port,
								unit: "publication",
								pricingStatus: "unknown",
							};
						},
					},
				],
				capabilityManifest() {
					return {
						providerId: id,
						published: {},
						capabilities: {
							capabilities: [
								{
									port,
									features: [],
									productIds: [port],
									realizedBy: "catalog resolver realizer",
								},
							],
						},
						cost: { facts: [] },
					};
				},
			} satisfies RegistrableProvider;
		});
}

export function runnerHostPlannerProviders(
	camps: readonly CampTopology[],
): RegistrableProvider[] {
	const byProvider = new Map<string, Set<string>>();
	for (const camp of camps) {
		if (runnerHostIdForCamp(camp.campId) === undefined) continue;
		const regions = byProvider.get(camp.provider) ?? new Set<string>();
		for (const region of camp.regions) regions.add(region);
		byProvider.set(camp.provider, regions);
	}
	const port = RUNNER_HOST_PRODUCT_ID;
	return [...byProvider.entries()]
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([id, regions]) => ({
			id,
			regions: [...regions].sort(),
			capabilities: [
				{
					port,
					satisfies(request) {
						if (request.port !== port) return { kind: "none" };
						return (request.features ?? []).length === 0
							? { kind: "full" }
							: { kind: "partial", missing: [...(request.features ?? [])] };
					},
					estimateCost() {
						return {
							marginalPrice: "0",
							sku: port,
							unit: "runner-host",
							pricingStatus: "unknown",
						};
					},
				},
			],
			capabilityManifest() {
				return {
					providerId: id,
					published: {},
					capabilities: {
						capabilities: [
							{
								port,
								features: [],
								productId: port,
								realizedBy: "runner-host realizer (hobo deploy agent run)",
							},
						],
					},
					cost: { facts: [] },
				};
			},
		}));
}

export function sourceDeclaredBindle(
	freight: FreightRecord,
	sources: readonly FreightSourceRecord[],
):
	| Readonly<{ declaration: CdJsonObject; digest: `sha256:${string}` }>
	| undefined {
	const manifest = freight.manifest;
	if (!manifest || manifest.bindle !== RUNNER_FLEET_BINDLE) return undefined;
	if (freight.origin !== FreightOrigin.SOURCE_DISCOVERY) return undefined;
	const source = sources.find((entry) => entry.name === freight.sourceName);
	if (!source || source.bindle !== manifest.bindle) return undefined;
	const digest = definitionDigest(source);
	if (digest !== manifest.declarationHash || !isSha256(digest))
		return undefined;
	return { declaration: { ...runnerFleetDeclaration() }, digest };
}

const isSha256 = (value: string): value is `sha256:${string}` =>
	/^sha256:[0-9a-f]{64}$/u.test(value);

function resolveRefusal(
	campId: CampId,
	code: string,
	message: string,
	remediation: string,
) {
	return {
		ok: false as const,
		reasons: [
			create(ReasonRecordSchema, {
				code,
				message,
				remediation,
				subject: campId,
			}),
		],
	};
}

export function withRunnerHostRealization(
	inner: SetResolver,
	desired: DesiredStateReader,
): SetResolver {
	const resolver: SetResolver = {
		async resolve(input, ctx) {
			const outcome = await inner.resolve(input, ctx);
			if (!outcome.ok) return outcome;
			if (input.intent === "down" || input.intent === "depart") return outcome;
			const planned = outcome.value.resolved;
			if (
				!planned.plan.resources.some(
					(resource) => resource.productId === RUNNER_HOST_PRODUCT_ID,
				)
			)
				return outcome;
			if (runnerHostIdForCamp(input.campId) === undefined)
				return resolveRefusal(
					input.campId,
					"runner-host-camp-unbound",
					`Camp ${input.campId} is not a runner host, but its Set resolved a ${RUNNER_HOST_PRODUCT_ID} row`,
					"Promote the runner fleet's Freight only to its Camps (hobo-ci-runners/<host id>).",
				);
			const parameters = runnerHostRealizationParameters(
				input.freight.manifest?.artifacts ?? [],
			);
			if (!parameters)
				return resolveRefusal(
					input.campId,
					"runner-host-image-unresolved",
					`Freight ${input.freight.freightId} carries no hobo-ci-worker image pinned by @sha256 digest`,
					"Promote Freight from the runner fleet's source (hobo-ci-runner-image), whose image artifact is pinned by its manifest digest.",
				);
			const resolved = createResolvedDeploymentSet({
				tenant: planned.tenant,
				environment: planned.environment,
				campId: planned.campId,
				plan: {
					...planned.plan,
					resources: planned.plan.resources.map((resource) =>
						resource.productId === RUNNER_HOST_PRODUCT_ID
							? { ...resource, realizationParameters: { ...parameters } }
							: resource,
					),
				},
				matches: planned.matches,
				gatekeeper: planned.gatekeeper,
				secretRefs: planned.secretRefs,
				...(planned.progressive !== undefined
					? { progressive: planned.progressive }
					: undefined),
			});
			const delta = outcome.value.delta;
			const base = input.base ?? (await desired.current(input.campId));
			const before = base ? await desired.resolved(base) : undefined;
			const source =
				input.sourceCampId && input.sourceCampId !== input.campId
					? await desired.current(input.sourceCampId)
					: undefined;
			const sourceResolved: ResolvedDeploymentSet | undefined = source
				? await desired.resolved(source)
				: undefined;
			return {
				ok: true as const,
				value: {
					resolved,
					delta: create(DeltaRecordSchema, {
						...delta,
						deltaId: deltaIdFor({
							campId: input.campId,
							freightId: input.freight.freightId,
							intent: input.intent,
							baseSetId: base?.setId ?? "",
							contentHash: resolved.contentHash,
						}),
						changes: diffResolvedSets(before, resolved),
						infrastructureDiff: sourceResolved
							? diffResolvedSets(sourceResolved, resolved)
							: delta.infrastructureDiff,
					}),
				},
			};
		},
	};
	return Object.freeze(resolver);
}

function refusalOf(
	error: Error,
	ctx?: Readonly<{ campId: string; credentialRef: string }>,
) {
	const refused = releaseFreightRefusalOf(error);
	const code =
		error instanceof ResolverError || error instanceof CatalogRealizerError
			? error.code
			: refused.code;
	if (refused.structured) {
		return {
			code,
			message: error.message,
			structured: refused.structured,
		};
	}
	if (error instanceof GithubPagesRefusal && ctx) {
		const structured = releaseFreightStructuredFromFields({
			credentialRef: ctx.credentialRef,
			requestedScope: `cd-realize:${ctx.campId}`,
			detailKind: error.reason,
		});
		if (structured) {
			return { code, message: error.message, structured };
		}
	}
	if (error instanceof OciRegistryRefusal && ctx) {
		const realizeScope = `cd-realize:${ctx.campId}`;
		const structured = releaseFreightStructuredFromFields({
			credentialRef: ctx.credentialRef,
			requestedScope: ociStructuredScopePayload(
				error.reason,
				error.scopePayload,
				realizeScope,
			),
			detailKind: error.reason,
		});
		if (structured) {
			return { code, message: error.message, structured };
		}
	}
	return { code, message: error.message };
}

function realizerReason(
	code: string,
	message: string,
	remediation: string,
	structured?: ReasonStructuredDetail,
) {
	if (structured) {
		return create(ReasonRecordSchema, {
			code,
			message,
			remediation,
			structured,
		});
	}
	return create(ReasonRecordSchema, {
		code,
		message,
		remediation,
	});
}

export function createCatalogResolverRealizer(
	deps: Readonly<{
		topology: TopologyReader;
		freight: (id: FreightId) => Promise<FreightRecord | undefined>;
		artifacts: { get(digest: string): Promise<Uint8Array | undefined> };
		http: HttpTransport;
		credentials: CredentialResolver;
		now: () => number;
	}>,
): Realizer {
	async function bindingOf(input: RealizeInput): Promise<
		| Readonly<{
				binding: CatalogCampBinding;
				freight: CatalogFreight;
		  }>
		| readonly ReasonRecord[]
	> {
		const camp = await deps.topology.camp(input.campId);
		if (!camp)
			return [
				realizerReason(
					"catalog-camp-unknown",
					`Camp ${input.campId} is not declared`,
					"Declare the Camp in the topology (--yard, HOBO_CD_TOPOLOGY).",
				),
			];
		const binding = catalogCampBinding(camp, {
			artifacts: {
				get: (digest) => deps.artifacts.get(digest as `sha256:${string}`),
			},
			resolveCredential: (ref) =>
				deps.credentials.resolve(ref, `cd-realize:${input.campId}`),
		});
		if (!binding)
			return [
				realizerReason(
					"compose-realizer-missing",
					`Camp ${input.campId} (provider ${camp.provider}) has no catalog resolver realizer`,
					"Declare the Camp on @hobo/cloud-npm, @hobo/cloud-oci-registry or @hobo/cloud-github, or compose another conductor realizer.",
				),
			];
		// SAFETY: a Set names the Freight id it was resolved from.
		const record = await deps.freight(input.desired.freightId as FreightId);
		if (!record?.manifest)
			return [
				realizerReason(
					"catalog-freight-missing",
					`Freight ${input.desired.freightId} of Set ${input.desired.setId} is not recorded`,
					"Record the Freight before promoting it.",
				),
			];
		return {
			binding,
			freight: {
				freightId: record.freightId,
				labels: { ...record.manifest.labels },
				artifacts: record.manifest.artifacts.map((artifact) => ({
					name: artifact.name,
					kind: ArtifactKind[artifact.kind] ?? "",
					digest: artifact.digest,
					coordinate: artifact.coordinate,
				})),
			},
		};
	}

	function observation(
		input: RealizeInput,
		status: ReconcileStatus,
		reasons: readonly ReasonRecord[],
		resources: readonly Readonly<{
			resource: string;
			physicalId: string;
			healthy: boolean;
		}>[] = [],
	): ReconcileObservationRecord {
		return create(ReconcileObservationRecordSchema, {
			campId: input.campId,
			setId: input.desired.setId,
			reconcilerId: input.reconcilerId,
			fenceToken: String(input.fence),
			status,
			reasons: [...reasons],
			observedAt: new Date(deps.now()).toISOString(),
			resources: resources.map((r) =>
				create(ResourceObservationSchema, {
					...r,
					kind: "catalog-resolver",
				}),
			),
		});
	}

	const memories = new Map<string, Set<string>>();

	async function pass(
		input: RealizeInput,
		asked: "converge" | "observe",
	): Promise<ReconcileObservationRecord> {
		let bound: Awaited<ReturnType<typeof bindingOf>>;
		try {
			bound = await bindingOf(input);
		} catch (error) {
			return blocked(
				input,
				refusalOf(error instanceof Error ? error : new Error(String(error))),
			);
		}
		if (!("binding" in bound))
			return observation(input, ReconcileStatus.BLOCKED, bound);
		const { binding, freight } = bound;

		const mode = binding.mode === "observe" ? "observe" : asked;
		let memory = memories.get(input.campId);
		if (!memory) {
			memory = new Set<string>();
			memories.set(input.campId, memory);
		}
		const http = binding.transport?.(deps.http, memory) ?? deps.http;
		const resources: {
			resource: string;
			physicalId: string;
			healthy: boolean;
		}[] = [];
		try {
			const requests = binding.requests(freight);
			if (requests.length === 0)
				return observation(input, ReconcileStatus.BLOCKED, [
					realizerReason(
						"catalog-freight-empty",
						`Freight ${freight.freightId} has no artifact ${binding.providerId} realizes`,
						"Record the artifacts this Camp publishes in the Freight.",
					),
				]);
			const resolver = binding.registry.get(binding.productId);
			if (!resolver)
				throw new ResolverError(
					"RESOLVER_PRODUCT_UNSUPPORTED",
					`${binding.providerId} registry has no ${binding.productId} resolver`,
				);
			let pending = false;
			for (const request of requests) {
				const outcome =
					mode === "converge"
						? await resolver.reconcile(request, http)
						: await resolver.read?.(request, http);

				const ready = outcome?.outputs.ready === true;
				if (!ready) pending = true;
				resources.push({
					resource: request.ref.logicalId,
					physicalId: outcome?.physicalId ?? "",
					healthy: ready,
				});
			}
			return pending
				? observation(input, ReconcileStatus.CONVERGING, [], resources)
				: observation(input, ReconcileStatus.CONVERGED, [], resources);
		} catch (error) {
			return blocked(
				input,
				refusalOf(error instanceof Error ? error : new Error(String(error)), {
					campId: input.campId,
					credentialRef: binding.credentialRef,
				}),
				resources,
			);
		}
	}

	function blocked(
		input: RealizeInput,
		refusal: Readonly<{
			code: string;
			message: string;
			structured?: ReasonStructuredDetail;
		}>,
		resources: Parameters<typeof observation>[3] = [],
	): ReconcileObservationRecord {
		return observation(
			input,
			ReconcileStatus.BLOCKED,
			[
				realizerReason(
					refusal.code,
					refusal.message,
					"Fix the cause the resolver names; the next pass re-observes and is idempotent.",
					refusal.structured,
				),
			],
			resources,
		);
	}

	return Object.freeze({
		converge: (input: RealizeInput, _ctx: CdContext) => pass(input, "converge"),
		observe: (input: RealizeInput, _ctx: CdContext) => pass(input, "observe"),
	} satisfies Realizer);
}

export function agentReconciler(
	input: Readonly<{
		feedUrl: string;
		reconcilerId: string;
		privateJwk: CdJsonObject;
		svid: string;
		credential?: () => Promise<string>;
		campIds: readonly CampId[];
		realizer: Realizer;
		store: DurableEventStore;
		tenant: string;
		now: () => number;
		http?: HttpTransport;
		telemetryEndpoint?: string;
	}>,
): CampReconciler {
	const http =
		input.http ?? createBoundedFetchTransport({ fetchImpl: globalThis.fetch });
	// SAFETY: an enrolled reconciler id (the feed verifies it on every request).
	const reconcilerId = input.reconcilerId as ReconcilerId;
	const transport = defaultCdFactories.createHttpTransport({
		baseUrl: stationOriginOf(input.feedUrl),
		http,
		reconcilerId,
		privateJwk: input.privateJwk,
		svid: input.svid,
		credential: input.credential,
		now: input.now,
	});
	return defaultCdFactories.createCampReconciler({
		diagnostics: releaseDiagnostics,
		store: input.store,
		tenant: input.tenant,
		now: input.now,
		reconcilerId,
		mode: ReconcilerMode.AGENT,
		campIds: input.campIds,
		holderId: `agent:${input.reconcilerId}`,
		transport,
		realizer: input.realizer,
		drift: createDriftPolicy(),
		telemetry: input.telemetryEndpoint
			? defaultCdFactories.createTelemetrySink({
					http,
					endpoint: input.telemetryEndpoint,
				})
			: DISABLED_TELEMETRY,
	});
}

export async function cdYardDeployment(
	runtime: CdRuntime,
): Promise<Extract<YardDeployment, { kind: "cd" }>> {
	const { parseFreightManifest, writeFreightManifest } = await import(
		"@hobo/cd-core/freight"
	);
	return Object.freeze({
		kind: "cd",
		cd: {
			freight: runtime.cd.freight,
			artifacts: runtime.cd.artifacts,
			desired: runtime.cd.desired,
			promotions: runtime.cd.promotions,
			createReconciler: runtime.cd.createReconciler,
		},
		freightManifest: {
			write: writeFreightManifest,
			parse: (bytes: Uint8Array) => parseFreightManifest(bytes),
		},
		telemetry: runtime.cd.sink,
		now: runtime.ctx.now,
	});
}

export const CD_KUBE_FLEET_ENV = "HOBO_CD_KUBE_FLEET";

async function openKubeFleet(
	input: Readonly<{
		env: Readonly<Record<string, string | undefined>>;
		cwd: string;
		http: HttpTransport;
		credentials: CredentialResolver;
		now: () => number;
	}>,
): Promise<
	| Outcome<
			Readonly<{
				realizer?: (scope: ComposedContinuousDelivery["scope"]) => Realizer;
				topology?: TopologyReader;
			}>
	  >
	| undefined
> {
	const file = input.env[CD_KUBE_FLEET_ENV]?.trim();
	if (!file) return undefined;
	try {
		const { readFile } = await import("node:fs/promises");
		const { resolve } = await import("node:path");
		const parsed: unknown = JSON.parse(
			await readFile(resolve(input.cwd, file), "utf8"),
		);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
			throw new Error(`${file} must hold a JSON object`);
		// SAFETY: a JSON object, parsed member by member by @hobo/cd-kube-fleet below.
		const config = parsed as Record<string, CdJsonObject | undefined>;
		const fleet = await import("@hobo/cd-kube-fleet");
		const deps = { http: input.http, credentials: input.credentials };
		let realizer:
			| ((scope: ComposedContinuousDelivery["scope"]) => Realizer)
			| undefined;
		if (config.ocm && config.karmada)
			throw new Error("configure exactly one of ocm or karmada per Station");
		if (config.ocm) {
			const parsedConfig = fleet.parseOcmRealizerConfig(config.ocm);
			realizer = (scope) =>
				fleet.ocmRealizer({
					...deps,
					config: parsedConfig,
					telemetry: scope.telemetry,
					observeFields: (campId: CampId) =>
						scope.posture.observeFields(campId),
				});
		} else if (config.karmada) {
			const parsedConfig = fleet.parseKarmadaRealizerConfig(config.karmada);
			realizer = (scope) =>
				fleet.karmadaRealizer({
					...deps,
					config: parsedConfig,
					telemetry: scope.telemetry,
					observeFields: (campId: CampId) =>
						scope.posture.observeFields(campId),
				});
		}
		let topology: TopologyReader | undefined;
		if (config.clusterProfiles) {
			const inventory = fleet.clusterProfileInventory({
				...deps,
				config: fleet.parseClusterProfileImport(config.clusterProfiles),
				now: input.now,
			});
			await inventory.list();
			topology = inventory.topology();
		}
		return {
			ok: true,
			value: {
				...(realizer ? { realizer } : undefined),
				...(topology ? { topology } : undefined),
			},
		};
	} catch {
		return refusal(
			"cd-kube-fleet-invalid",
			"The Kubernetes fleet could not be read or initialized.",
			"Fix the HOBO_CD_KUBE_FLEET file: one of ocm|karmada realizer records, and optionally clusterProfiles (see apps/cli/CD.md).",
		);
	}
}

function campsOf(flags: CdJsonObject): CampId[] {
	const value = flags.camp;
	// SAFETY: opaque Camp ids; the feed refuses Camps the agent was not accepted for.
	return (typeof value === "string" ? value : "")
		.split(",")
		.map((s) => s.trim())
		.filter((s) => s !== "") as CampId[];
}

async function runAgentProcess(
	input: Readonly<{
		flags: CdJsonObject;
		cwd: string;
		realizer: Realizer;
		store: DurableEventStore;
		tenant: string;
		now: () => number;
		http: HttpTransport;
		env: Readonly<Record<string, string | undefined>>;
	}>,
): Promise<Outcome<Readonly<{ reconcilerId: string; stoppedAt: string }>>> {
	const text = (name: string) => {
		const v = input.flags[name];
		return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
	};
	const feedUrl = text("feed");
	const reconcilerId = text("reconciler");
	const keyFile = text("key-file");
	const svidFile = text("svid-file");
	const camps = (text("camp") ?? "")
		.split(",")
		.map((s) => s.trim())
		.filter((s) => s !== "");
	if (
		!feedUrl?.startsWith("https://") ||
		!reconcilerId ||
		!keyFile ||
		!svidFile ||
		camps.length === 0
	)
		return refusal(
			"agent-run-usage",
			"agent run needs --feed https://…/v1/cd/, --reconciler, --key-file, --svid-file and --camp",
			"hobo deploy agent run --feed <https://station/v1/cd/> --reconciler <id> --key-file <private.jwk.json> --svid-file <svid> --camp <a,b>",
		);
	const { readFile } = await import("node:fs/promises");
	const { resolve } = await import("node:path");
	const parsedKey: unknown = JSON.parse(
		await readFile(resolve(input.cwd, keyFile), "utf8"),
	);
	if (
		typeof parsedKey !== "object" ||
		parsedKey === null ||
		Array.isArray(parsedKey)
	)
		return refusal(
			"agent-jwk-invalid",
			`${keyFile} is not a JWK object`,
			"Pass the agent's private JWK file; it never leaves the agent.",
		);
	const svid = (await readFile(resolve(input.cwd, svidFile), "utf8")).trim();
	const reconciler = agentReconciler({
		feedUrl,
		reconcilerId,
		// SAFETY: checked to be a JSON object above.
		privateJwk: parsedKey as CdJsonObject,
		svid,
		credential: async () =>
			(await readFile(resolve(input.cwd, svidFile), "utf8")).trim(),
		// SAFETY: opaque Camp ids; the feed refuses Camps the agent was not accepted for.
		campIds: camps as CampId[],
		realizer: input.realizer,
		store: input.store,
		tenant: input.tenant,
		now: input.now,
		http: input.http,
		...(input.env.OTEL_EXPORTER_OTLP_ENDPOINT
			? { telemetryEndpoint: input.env.OTEL_EXPORTER_OTLP_ENDPOINT }
			: undefined),
	});
	const abort = new AbortController();
	const stop = () => abort.abort();
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	try {
		await reconciler.run(abort.signal);
	} finally {
		process.removeListener("SIGINT", stop);
		process.removeListener("SIGTERM", stop);
	}
	return {
		ok: true,
		value: { reconcilerId, stoppedAt: new Date(input.now()).toISOString() },
	};
}
