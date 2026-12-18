import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { YARD_GENERATION_CONNECTORS } from "@hobo/cloud-defaults/broker-connectors";
import { ensureHoboHome } from "@hobo/core/hobo-home";
import type { HoboRuntimeHost } from "@hobo-labs/core";
import { must } from "@hobo-labs/core/total-access";
import {
	type BrokerCatalog,
	type BrokerCatalogDefinition,
	type BrokerPolicySet,
	type BrokerResolution,
	buildDeploymentRequestFromParts,
	contentHashOf,
	createBroker,
	createDefaultEventStoreFoldResolvers,
	createGenerationSignalResolver,
	createSimulatedYardConnector,
	defaultYardGenerationConnectors,
	type HoboBroker,
	LOCAL_HOST_PROVIDER_ID,
	LOCAL_HOST_REGION,
	resolveBindleDeployment,
	type YardPlacementReceipt,
} from "@hobo-labs/engine/matching/broker";
import {
	initStation,
	listStationIds,
	resolveStationContext,
} from "@hobo-labs/platform-sdk";
import {
	isProviderYard,
	type ProviderYard,
} from "@hobo-labs/platform-sdk/orchestration";
import { ensureIsolatedWasmToolchain } from "@hobo-labs/platform-sdk/runtimes/wasm";
import {
	assertNoBindleProviderSelection,
	BINDLE_PROVIDER_SELECTION_FORBIDDEN,
	BINDLE_PROVIDER_SELECTION_REMEDIATION,
	type BindleDefinition,
	collectRequiredRuntimes,
	type RequiredRuntimeKind,
} from "@hobo-labs/sdk";
import {
	type ComponentHostKind,
	DEFAULT_COMPONENT_HOST,
	defaultHoboHome,
	loadBareMetalYardConfig,
	normalizeComponentHostKind,
	openBareMetalYard,
	yardConfigPath,
} from "./bare-metal-yard.js";
import {
	embeddedExecutionYard,
	embeddedHostOf,
} from "./embedded-execution-yard.js";
import { loadHoboProfile, setDefaultStation } from "./hobo-profile.js";
import { getRuntimeHost } from "./host-registry.js";
import {
	installedHostKinds,
	isRuntimeInstalled,
} from "./installed-runtimes.js";
import { isJsonObject, isJsonString, parseJsonValue } from "./json.js";
import { approvedLocalContainers } from "./local-containers.js";
import { RUNTIME_PROVIDER_IDS } from "./runtime-catalog.js";

// public-contract: embedded broker-runtime document schema id.
export const EMBEDDED_BROKER_SCHEMA = "hobo.broker-runtime/v1" as const;
// public-contract: provider id the wasm-sandbox yard registers under.

const EMBEDDED_LOCAL_FEE_POLICY_HASH = contentHashOf({
	schema: "hobo.embedded-local-service-fee/v1",
	ownerTenantId: "local",
	providerId: LOCAL_HOST_PROVIDER_ID,
	region: LOCAL_HOST_REGION,
	unit: "hour",
	marginalPrice: "0.00",
	liabilityBoundMicros: 0,
});

export interface EmbeddedBrokerState {
	readonly schemaVersion: typeof EMBEDDED_BROKER_SCHEMA;
	readonly brokerId: string;
	readonly preferredComponentHost: ComponentHostKind;
	readonly catalogHash: string;
	readonly updatedAt: string;
}

export interface PlacementResult {
	readonly outcome: "resolved" | "rejected";
	readonly brokerId: string;
	readonly campId: string;
	readonly yardName: string;
	readonly componentHost: ComponentHostKind;
	readonly providerId: string;
	readonly resolution: BrokerResolution;
	readonly requiredRuntimes?: readonly RequiredRuntimeKind[];
	readonly yardPlacement?: YardPlacementReceipt;

	readonly message: string;
	readonly remediation?: readonly string[];
	readonly workloadDigest?: `sha256:${string}`;
	readonly localContainerDigest?: `sha256:${string}`;
}

function brokerStatePath(hoboHome: string): string {
	return join(hoboHome, "broker-runtime.json");
}

function portForResourceKind(kind: string): string {
	if (kind === "web") return "hobo:web-app";
	if (kind === "api" || kind === "service") return "hobo:http-service";
	if (kind === "kv") return "hobo:key-value";
	if (kind === "bucket") return "hobo:object-store";
	if (kind === "queue") return "hobo:message-queue";
	if (kind === "data") return "hobo:event-store";
	if (kind === "container") return "hobo:container";
	if (kind === "wasm-component") return "hobo:wasm-component";
	if (kind === "external") return "hobo:external";
	return `hobo:${kind}`;
}

export { collectRequiredRuntimes } from "@hobo-labs/sdk";

function definitionEntry(options: {
	readonly id: string;
	readonly providerId: string;
	readonly port: string;
	readonly features?: readonly string[];
	readonly marginalPrice: string;
	readonly pricingStatus: "estimate" | "verified-zero";
}): BrokerCatalogDefinition {
	return {
		id: options.id,
		providerId: options.providerId,
		port: options.port,
		features: [...(options.features ?? [])],
		regions: [LOCAL_HOST_REGION],
		cost: {
			sku: options.providerId,
			unit: "hour",
			marginalPrice: options.marginalPrice,
			pricingStatus: options.pricingStatus,
		},
		satisfies: (req) =>
			req.port === options.port || options.port === "*"
				? { kind: "full" }
				: { kind: "none" },
	};
}

export function createYardBrokerCatalog(options: {
	readonly includeWasmSandbox: boolean;
	readonly includeOci?: boolean;
}): BrokerCatalog {
	const definitions: BrokerCatalogDefinition[] = [
		definitionEntry({
			id: `${LOCAL_HOST_PROVIDER_ID}:http`,
			providerId: LOCAL_HOST_PROVIDER_ID,
			port: "hobo:http-service",
			marginalPrice: "0.00",
			pricingStatus: "verified-zero",
		}),
		definitionEntry({
			id: `${LOCAL_HOST_PROVIDER_ID}:web`,
			providerId: LOCAL_HOST_PROVIDER_ID,
			port: "hobo:web-app",
			marginalPrice: "0.00",
			pricingStatus: "verified-zero",
		}),
		definitionEntry({
			id: `${LOCAL_HOST_PROVIDER_ID}:*`,
			providerId: LOCAL_HOST_PROVIDER_ID,
			port: "*",
			marginalPrice: "0.00",
			pricingStatus: "verified-zero",
		}),
	];
	if (options.includeWasmSandbox) {
		definitions.push(
			definitionEntry({
				id: `${RUNTIME_PROVIDER_IDS.wasm}:http`,
				providerId: RUNTIME_PROVIDER_IDS.wasm,
				port: "hobo:http-service",
				features: ["wasm-sandbox"],
				marginalPrice: "0.00",
				pricingStatus: "verified-zero",
			}),
			definitionEntry({
				id: `${RUNTIME_PROVIDER_IDS.wasm}:web`,
				providerId: RUNTIME_PROVIDER_IDS.wasm,
				port: "hobo:web-app",
				features: ["wasm-sandbox"],
				marginalPrice: "0.00",
				pricingStatus: "verified-zero",
			}),
			definitionEntry({
				id: `${RUNTIME_PROVIDER_IDS.wasm}:*`,
				providerId: RUNTIME_PROVIDER_IDS.wasm,
				port: "*",
				features: ["wasm-sandbox", "component-host"],
				marginalPrice: "0.00",
				pricingStatus: "verified-zero",
			}),
		);
	}
	if (options.includeOci) {
		definitions.push(
			definitionEntry({
				id: `${RUNTIME_PROVIDER_IDS.oci}:http`,
				providerId: RUNTIME_PROVIDER_IDS.oci,
				port: "hobo:http-service",
				features: ["kubernetes-oci", "container"],
				marginalPrice: "0.01",
				pricingStatus: "estimate",
			}),
			definitionEntry({
				id: `${RUNTIME_PROVIDER_IDS.oci}:*`,
				providerId: RUNTIME_PROVIDER_IDS.oci,
				port: "*",
				features: ["kubernetes-oci", "container", "component-host"],
				marginalPrice: "0.01",
				pricingStatus: "estimate",
			}),
		);
	}
	const catalogHash = `sha256:yard-broker:${options.includeWasmSandbox ? "w" : ""}${options.includeOci ? "o" : ""}:${options.includeWasmSandbox || options.includeOci ? "x" : "local"}`;
	return {
		catalogHash,
		definitions: () => definitions.map((d) => ({ ...d })),
	};
}

export function defaultEmbeddedPolicySet(
	brokerId: string,
	options: { readonly preferWasmSandbox: boolean } = {
		preferWasmSandbox: true,
	},
): BrokerPolicySet {
	return {
		schemaVersion: "hobo.broker/v1",
		brokerId,
		placementPolicies: [
			{
				id: "pp-embedded-default",
				scopeKind: "bindle",
				objective: "min-cost",
				allowedProviders: [],
				deniedProviders: options.preferWasmSandbox
					? []
					: [RUNTIME_PROVIDER_IDS.wasm],
				allowedRegions: [],
				requireExplicitCamps: false,
			},
		],
		billing: {
			quota: "deployments/day",
			quotaUsed: 0,
			quotaLimit: 10_000,
			budgetUsd: 0,
			spendCapUsd: 0,
		},
		delivery: { reconcilerMode: "conductor", syncMode: "auto", prune: false },
		requiredConnectorKinds: [],
	};
}

export function loadEmbeddedBrokerState(
	hoboHome: string = defaultHoboHome(),
): EmbeddedBrokerState | null {
	const path = brokerStatePath(hoboHome);
	if (!existsSync(path)) return null;
	const raw = parseJsonValue(readFileSync(path, "utf8"));
	if (
		!isJsonObject(raw) ||
		raw.schemaVersion !== EMBEDDED_BROKER_SCHEMA ||
		!isJsonString(raw.brokerId) ||
		!isJsonString(raw.catalogHash) ||
		!isJsonString(raw.updatedAt)
	)
		throw new TypeError("invalid embedded broker state");
	return {
		schemaVersion: EMBEDDED_BROKER_SCHEMA,
		brokerId: raw.brokerId,
		preferredComponentHost: normalizeComponentHostKind(
			raw.preferredComponentHost,
		),
		catalogHash: raw.catalogHash,
		updatedAt: raw.updatedAt,
	};
}

export function saveEmbeddedBrokerState(
	state: EmbeddedBrokerState,
	hoboHome: string = defaultHoboHome(),
): string {
	ensureHoboHome(hoboHome);
	const path = brokerStatePath(hoboHome);
	writeFileSync(path, `${JSON.stringify(state, null, "\t")}\n`, "utf8");
	return path;
}

export async function ensureEmbeddedBroker(
	options: {
		readonly hoboHome?: string;
		readonly preferWasmSandbox?: boolean;
		readonly emitProgress?: (message: string) => void;
		readonly runtimeHost?: (kind: ComponentHostKind) => HoboRuntimeHost;
	} = {},
): Promise<{
	readonly state: EmbeddedBrokerState;
	readonly broker: HoboBroker;
	readonly catalog: BrokerCatalog;
	readonly wasmAvailable: boolean;
	readonly pins: Readonly<{
		stationId: string;
		railHash: string;
		bootstrapActive: boolean;
	}>;
}> {
	const hoboHome = options.hoboHome ?? defaultHoboHome();
	const emit = options.emitProgress ?? (() => {});
	const installed = installedHostKinds(hoboHome);
	const wasmInstalled = installed.includes("wasm");
	const ociInstalled = installed.includes("oci");

	let wasmAvailable = false;
	if (wasmInstalled) {
		try {
			await ensureIsolatedWasmToolchain({
				hoboHome,
				download: options.preferWasmSandbox !== false,
				emitProgress: emit,
			});
			wasmAvailable = true;
		} catch {
			wasmAvailable = false;
			emit("hobo broker-runtime: wasm component host is unavailable");
		}
	}

	let ociReady = false;
	if (ociInstalled) {
		try {
			const ensure = await (options.runtimeHost ?? getRuntimeHost)(
				"oci",
			).ensure({
				hoboHome,
				emitProgress: emit,
			});
			ociReady = ensure.ready;
		} catch {
			ociReady = false;
			emit("hobo broker-runtime: oci runtime ensure failed");
		}
	}

	const includeOci = ociInstalled && ociReady;
	const preferWasm = wasmInstalled && wasmAvailable;
	const existing = loadEmbeddedBrokerState(hoboHome);
	const brokerId = existing?.brokerId ?? `broker:local/${hostname()}`;
	const catalog = createYardBrokerCatalog({
		includeWasmSandbox: preferWasm,
		includeOci,
	});
	const policies = defaultEmbeddedPolicySet(brokerId, {
		preferWasmSandbox: preferWasm,
	});
	const profile = loadHoboProfile(hoboHome);
	const existingStations = listStationIds(hoboHome);
	if (
		existingStations.length === 0 &&
		profile?.defaultStation?.id === undefined &&
		!isJsonString(process.env.HOBO_STATION)
	) {
		const boot = initStation({
			hoboHome,
			id: "station:local",
			name: "local",
			tenant: "local",
		});
		setDefaultStation(
			hoboHome,
			{ id: boot.stationId, dataDir: boot.dataDir },
			boot.occupancy.activeRailHash,
		);
		emit(`hobo broker-runtime: bootstrapped ${boot.stationId} for local Yard`);
	}
	const stationCtx = resolveStationContext({
		hoboHome,
		...(isJsonString(process.env.HOBO_STATION)
			? { stationEnv: process.env.HOBO_STATION }
			: undefined),
		...(loadHoboProfile(hoboHome)?.defaultStation?.id !== undefined
			? {
					profileStationId: must(
						must(loadHoboProfile(hoboHome), "loadHoboProfile(hoboHome)")
							.defaultStation,
						"loadHoboProfile(hoboHome)!.defaultStation",
					).id,
				}
			: existingStations[0] !== undefined
				? { profileStationId: existingStations[0] }
				: { profileStationId: "station:local" }),
	});
	const pins = stationCtx.client.pins();
	const broker = createBroker({
		policies,
		catalog,
		stationId: pins.stationId,
		railHash: pins.railHash,
	});
	const preferred: ComponentHostKind = includeOci
		? "oci"
		: preferWasm
			? "wasm"
			: "local";
	const state: EmbeddedBrokerState = {
		schemaVersion: EMBEDDED_BROKER_SCHEMA,
		brokerId,
		preferredComponentHost: preferred,
		catalogHash: catalog.catalogHash,
		updatedAt: new Date().toISOString(),
	};
	saveEmbeddedBrokerState(state, hoboHome);
	emit(
		`hobo broker-runtime: ready ${brokerId} (prefer ${state.preferredComponentHost})`,
	);
	return { state, broker, catalog, wasmAvailable: preferWasm, pins };
}

async function localContainerApproval(
	options: Omit<Parameters<typeof resolveBindlePlacement>[0], "yard">,
	hoboHome: string,
	runtimes: readonly string[],
) {
	const { projectDir, workloadDigest, definition } = options;
	if (
		!projectDir ||
		!workloadDigest ||
		!/^sha256:[a-f0-9]{64}$/u.test(workloadDigest) ||
		!runtimes.includes("oci") ||
		runtimes.some((runtime) => runtime !== "oci")
	)
		return undefined;
	const resources = Object.values(definition.resources);
	if (
		!resources.length ||
		resources.some((resource) => resource.kind !== "container")
	)
		return undefined;
	try {
		assertNoBindleProviderSelection(definition);
	} catch {
		return undefined;
	}
	const request = Object.freeze({
		projectDir,
		hoboHome,
		definition,
		workloadDigest,
	});
	const graph = contentHashOf(definition);
	const approval = await approvedLocalContainers(request);
	if (!approval || !/^sha256:[a-f0-9]{64}$/u.test(approval.digest))
		return undefined;
	const { digest } = approval;
	return {
		digest,
		workloadDigest,
		async current() {
			const latest = await approvedLocalContainers(request);
			return latest?.digest === digest && contentHashOf(definition) === graph;
		},
	};
}

export async function resolveEmbeddedBindlePlacement(
	input: Omit<Parameters<typeof resolveBindlePlacement>[0], "yard">,
): Promise<PlacementResult> {
	const options = { ...input };
	const hoboHome = options.hoboHome ?? defaultHoboHome();
	const runtimes = [
		...collectRequiredRuntimes(options.definition),
		...(options.definition.requirements?.runtimes ?? []),
	];
	const approval = await localContainerApproval(options, hoboHome, runtimes);
	const host = approval
		? "local"
		: runtimes.includes("oci")
			? "oci"
			: isRuntimeInstalled("wasm", hoboHome)
				? "wasm"
				: "local";
	const yard = embeddedExecutionYard(
		loadBareMetalYardConfig(hoboHome)?.name ?? "local",
		host,
		options.projectDir,
		hoboHome,
	);
	return resolvePlacement({ ...options, hoboHome, yard }, approval);
}

export async function resolveBindlePlacement(options: {
	readonly definition: BindleDefinition;
	readonly hoboHome?: string;
	readonly yard: ProviderYard;
	readonly projectDir?: string;
	readonly campId?: string;
	readonly workloadDigest?: `sha256:${string}`;
	readonly selectionMode?: "exact" | "compatible" | "compatible-or-generate";
	readonly emitProgress?: (message: string) => void;
	readonly runtimeHost?: (kind: ComponentHostKind) => HoboRuntimeHost;
}): Promise<PlacementResult> {
	return resolvePlacement(options);
}

async function resolvePlacement(
	options: Parameters<typeof resolveBindlePlacement>[0],
	approval?: Awaited<ReturnType<typeof localContainerApproval>>,
): Promise<PlacementResult> {
	const requestedCampId = options.campId;
	const hoboHome = options.hoboHome ?? defaultHoboHome();
	const emit = options.emitProgress ?? (() => {});
	const yard = options.yard;
	if (!isProviderYard(yard)) {
		throw new TypeError(
			"Broker placement requires an imported provider Yard with executable mappings",
		);
	}
	const yardConfig = loadBareMetalYardConfig(hoboHome);
	const yardName = yard.name;
	const nativeHost = embeddedHostOf(yard);
	if (
		options.workloadDigest !== undefined &&
		!/^sha256:[a-f0-9]{64}$/u.test(options.workloadDigest)
	)
		throw new Error("Invalid project input digest");

	try {
		assertNoBindleProviderSelection(options.definition);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			outcome: "rejected",
			brokerId: "uninitialized",
			campId: requestedCampId ?? "unplaced",
			yardName,
			componentHost: yardConfig?.componentHost ?? DEFAULT_COMPONENT_HOST,
			providerId: "none",
			resolution: {
				outcome: "rejected",
				rejection: {
					schemaVersion: "hobo.broker/v1",
					requestId: "bindle-provider-check",
					brokerId: "uninitialized",
					// SAFETY: assertion required at this I/O or test boundary.
					policyHash: "sha256:none" as never,
					stationId: "uninitialized",
					railHash: "sha256:none",
					reasons: [
						{
							plane: "placement",
							code: BINDLE_PROVIDER_SELECTION_FORBIDDEN,
							message,
						},
					],
				},
				events: [],
			},
			message,
			remediation: [
				BINDLE_PROVIDER_SELECTION_REMEDIATION,
				"Remove .with({ provider }) / provider-specific Bindle annotations.",
				"Declare or request a provider-specific Yard and attach this Bindle deployment to it.",
			],
		};
	}

	const declaredRuntimeRequirements = () =>
		[...new Set(options.definition.requirements?.runtimes ?? [])].sort();
	const runtimeKinds = (): readonly RequiredRuntimeKind[] =>
		[
			...new Set([
				...collectRequiredRuntimes(options.definition),
				...declaredRuntimeRequirements().filter(
					(runtime): runtime is RequiredRuntimeKind =>
						runtime === "oci" || runtime === "wasm",
				),
			]),
		].sort();
	const declaredRuntimes = declaredRuntimeRequirements();
	const requiredRuntimes = runtimeKinds();
	const runtimeRequirementsCurrent = () => {
		try {
			const current = runtimeKinds();
			const currentDeclared = declaredRuntimeRequirements();
			return (
				current.length === requiredRuntimes.length &&
				current.every(
					(runtime, index) => runtime === requiredRuntimes[index],
				) &&
				currentDeclared.length === declaredRuntimes.length &&
				currentDeclared.every(
					(runtime, index) => runtime === declaredRuntimes[index],
				)
			);
		} catch {
			return false;
		}
	};
	const missingRuntimes =
		nativeHost === undefined
			? []
			: requiredRuntimes.filter(
					(runtime) =>
						!(runtime === "oci" && approval) &&
						!isRuntimeInstalled(runtime, hoboHome),
				);
	if (missingRuntimes.length > 0) {
		const message = `bindle requires runtime(s) [${missingRuntimes.join(", ")}] that are not installed on this yard/broker`;
		return {
			outcome: "rejected",
			brokerId: "uninitialized",
			campId: requestedCampId ?? "unplaced",
			yardName,
			componentHost: yardConfig?.componentHost ?? DEFAULT_COMPONENT_HOST,
			providerId: "none",
			resolution: {
				outcome: "rejected",
				rejection: {
					schemaVersion: "hobo.broker/v1",
					requestId: "runtime-check",
					brokerId: "uninitialized",
					// SAFETY: assertion required at this I/O or test boundary.
					policyHash: "sha256:none" as never,
					stationId: "uninitialized",
					railHash: "sha256:none",
					reasons: missingRuntimes.map((runtime) => ({
						plane: "placement" as const,
						code: "required-runtime-unavailable",
						message: `runtime ${runtime} is not installed (hobo add runtime-${runtime})`,
					})),
				},
				events: [],
			},
			requiredRuntimes,
			message,
			remediation: [
				...missingRuntimes.map((r) => `Install: hobo add runtime-${r}`),
				"Run `hobo up` again to prepare the runtime.",
				`Installed runtimes: ${installedHostKinds(hoboHome).join(", ") || "(none)"}`,
			],
		};
	}

	const { state, broker, catalog, pins } = await ensureEmbeddedBroker({
		hoboHome,
		emitProgress: emit,
		runtimeHost: options.runtimeHost ?? getRuntimeHost,
	});

	const resources = Object.values(options.definition.resources).map(
		(resource) => ({
			resourceId: resource.name,
			port: portForResourceKind(resource.kind),
			// SAFETY: assertion required at this I/O or test boundary.
			features: [] as string[],
		}),
	);

	const requirements = options.definition.requirements ?? {
		require: [],
		prefer: [],
		runtimes: requiredRuntimes,
		labels: {},
	};

	const baseRequest = buildDeploymentRequestFromParts({
		bindleName: options.definition.name,
		manifestHash:
			options.workloadDigest ??
			`sha256:${createHash("sha256")
				.update(
					JSON.stringify({
						name: options.definition.name,
						resources: Object.keys(options.definition.resources).sort(),
					}),
				)
				.digest("hex")}`,
		requirements: {
			require: [...requirements.require],
			prefer: [...requirements.prefer],
			runtimes: [...new Set([...requirements.runtimes, ...requiredRuntimes])],
			labels: { ...requirements.labels },
		},
		yard,
		selectionMode: options.selectionMode ?? "exact",
		allowGeneration: false,
		resources,
		ownerTenantId: "local",
		objective: "min-cost",
	});
	const deploymentRequest =
		requestedCampId === undefined
			? baseRequest
			: {
					...baseRequest,
					camp: {
						selectionMode: "exact" as const,
						campId: requestedCampId,
						layout: {
							require: [],
							prefer: [],
							labels: {},
							runtimeRequirements: [],
						},
					},
				};

	emit(
		`hobo broker-runtime: yard-first placement for bindle:${options.definition.name} → ${deploymentRequest.yard.requestedYardId}`,
	);

	const extensions = Object.values(YARD_GENERATION_CONNECTORS);
	const yardFirst = await resolveBindleDeployment(deploymentRequest, {
		connectors: defaultYardGenerationConnectors(
			extensions.map(createSimulatedYardConnector),
		),
		foldResolvers: createDefaultEventStoreFoldResolvers(
			extensions.map(createGenerationSignalResolver),
		),
		brokerId: state.brokerId,
		catalog,
		ownerTenantId: "local",
		seedLocalYard: nativeHost !== undefined,
		async authorizeLocalHosting(input) {
			if (
				input.ownerTenantId !== "local" ||
				nativeHost === undefined ||
				input.providerId !== LOCAL_HOST_PROVIDER_ID ||
				!runtimeRequirementsCurrent() ||
				input.catalogHash !== catalog.catalogHash ||
				input.request.spendEstimateUsd !== 0 ||
				input.placements.some(
					(placement) =>
						placement.providerId !== LOCAL_HOST_PROVIDER_ID ||
						!placement.definitionId.startsWith(`${LOCAL_HOST_PROVIDER_ID}:`) ||
						placement.region !== LOCAL_HOST_REGION ||
						placement.unit !== "hour" ||
						placement.marginalPrice !== "0.00",
				)
			)
				return undefined;
			if (approval) {
				if (
					nativeHost !== "local" ||
					requiredRuntimes.length !== 1 ||
					requiredRuntimes[0] !== "oci" ||
					declaredRuntimes.some((runtime) => runtime !== "oci") ||
					input.request.manifestHash !== approval.workloadDigest ||
					input.request.resources.length === 0 ||
					input.request.resources.some(
						(resource) => resource.port !== "hobo:container",
					) ||
					!(await approval.current()) ||
					!runtimeRequirementsCurrent()
				)
					return undefined;
				return {
					schemaVersion: "hobo.local-hosting-proof/v1",
					bindingDigest: input.bindingDigest,
					effect: "allow",
					obligationsSatisfied: true,
					policyHash: contentHashOf({
						schema: "hobo.embedded-local-container-service-fee/v1",
						feePolicy: EMBEDDED_LOCAL_FEE_POLICY_HASH,
						approvedPlan: approval.digest,
						workloadDigest: approval.workloadDigest,
					}),
					evidenceRef: `embedded-local-containers:${approval.digest}`,
					liabilityBoundMicros: 0,
				};
			}
			if (
				requiredRuntimes.length !== 0 ||
				declaredRuntimes.some((runtime) => runtime !== "local")
			)
				return undefined;
			return {
				schemaVersion: "hobo.local-hosting-proof/v1",
				bindingDigest: input.bindingDigest,
				effect: "allow",
				obligationsSatisfied: true,
				policyHash: EMBEDDED_LOCAL_FEE_POLICY_HASH,
				evidenceRef: "embedded-local-host:service-fee-only",
				liabilityBoundMicros: 0,
			};
		},
	});

	const approvalChanged =
		approval !== undefined &&
		yardFirst.outcome !== "rejected" &&
		!(await approval.current());
	const runtimeRequirementsChanged = !runtimeRequirementsCurrent();
	if (
		yardFirst.outcome === "rejected" ||
		!yardFirst.receipt ||
		approvalChanged ||
		runtimeRequirementsChanged
	) {
		const rejectionReasons = approvalChanged
			? [
					{
						plane: "placement",
						code: "local-container-approval-changed",
						message:
							"local container approval changed while placement was being resolved",
					},
				]
			: runtimeRequirementsChanged
				? [
						{
							plane: "placement",
							code: "runtime-requirements-changed",
							message:
								"runtime requirements changed while placement was being resolved",
						},
					]
				: (yardFirst.reasons ?? []);
		const reasons =
			rejectionReasons.map((r) => r.message).join("; ") ||
			"yard-first placement rejected";
		return {
			outcome: "rejected",
			brokerId: state.brokerId,
			campId: requestedCampId ?? "unplaced",
			yardName,
			componentHost: state.preferredComponentHost,
			providerId: "none",
			resolution: {
				outcome: "rejected",
				rejection: {
					schemaVersion: "hobo.broker/v1",
					requestId: deploymentRequest.requestId,
					brokerId: state.brokerId,
					policyHash: broker.policyHash,
					stationId: pins.stationId,
					railHash: pins.railHash,
					reasons: rejectionReasons.map((r) => ({
						// SAFETY: assertion required at this I/O or test boundary.
						plane: r.plane as "placement",
						code: r.code,
						message: r.message,
					})),
				},
				events: [],
			},
			requiredRuntimes,
			message: `broker rejected placement: ${reasons}`,
			remediation: [
				"Request a compatible Yard shape or register a ready Yard instance.",
				"Run `hobo doctor` to check local component hosts.",
				"Provider selection belongs on a Yard, not the Bindle.",
			],
		};
	}

	const receipt = yardFirst.receipt;
	const campId = receipt.selectedCampId;
	const providerId = receipt.selectedProviderId;
	const componentHost = requiredRuntimes.includes("oci")
		? "oci"
		: requiredRuntimes.includes("wasm")
			? "wasm"
			: (nativeHost ?? "cloud-native");

	openBareMetalYard({ hoboHome }).close();

	const resolution: BrokerResolution = {
		outcome: "resolved",
		receipt: {
			schemaVersion: "hobo.broker/v1",
			requestId: deploymentRequest.requestId,
			brokerId: state.brokerId,
			catalogHash: catalog.catalogHash,
			policyHash: broker.policyHash,
			placementPolicyId: "yard-first",
			stationId: pins.stationId,
			railHash: pins.railHash,
			placements: [...yardFirst.placements],
		},
		events: [],
	};

	return {
		outcome: "resolved",
		brokerId: state.brokerId,
		campId,
		yardName: receipt.selectedYardId.replace(/^yard:/, ""),
		componentHost,
		providerId,
		resolution,
		requiredRuntimes,
		yardPlacement: receipt,
		...(approval ? { localContainerDigest: approval.digest } : undefined),
		...(options.workloadDigest !== undefined
			? { workloadDigest: deploymentRequest.manifestHash }
			: undefined),
		message: `broker placed ${options.definition.name} on yard ${receipt.selectedYardId} provider ${providerId} (componentHost=${componentHost}, camp=${campId})`,
	};
}

export function describeBrokerRuntime(hoboHome: string = defaultHoboHome()) {
	return {
		yardConfigPath: yardConfigPath(hoboHome),
		brokerStatePath: brokerStatePath(hoboHome),
		yard: loadBareMetalYardConfig(hoboHome),
		broker: loadEmbeddedBrokerState(hoboHome),
	};
}

export function defaultComponentHostFromBroker(
	hoboHome: string = defaultHoboHome(),
): ComponentHostKind {
	return (
		loadEmbeddedBrokerState(hoboHome)?.preferredComponentHost ??
		DEFAULT_COMPONENT_HOST
	);
}
