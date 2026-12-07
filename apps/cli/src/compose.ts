import { SURROGATE_PATTERN } from "@hobo/secrets-opensesame";
import {
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
} from "./json.js";

interface HostContext {
	callImport: (
		importInterface: InterfaceId,
		operation: string,
		payload?: JsonValue,
	) => Promise<JsonValue>;
}

interface IncomingHttpRequest {
	readonly method: string;
	readonly path: string;
	readonly headers: readonly (readonly [string, string])[];
	readonly body: string;
}

function hostContextFrom(value: JsonValue | undefined): HostContext {
	if (!isJsonObject(value)) {
		throw new Error("component host context missing");
	}
	const callImport = Object.getOwnPropertyDescriptor(
		value,
		"callImport",
	)?.value;
	if (!(callImport instanceof Function)) {
		throw new Error("component host context missing callImport");
	}
	return { callImport };
}

function incomingHttpRequestFrom(
	value: JsonValue | undefined,
): IncomingHttpRequest {
	if (!isJsonObject(value)) {
		throw new Error("incoming http request missing");
	}
	const method = isJsonString(value.method) ? value.method : "GET";
	const path = isJsonString(value.path) ? value.path : "/";
	const body = isJsonString(value.body) ? value.body : "";
	const headers = Array.isArray(value.headers)
		? value.headers.flatMap((entry) => {
				if (!Array.isArray(entry) || entry.length < 2) return [];
				const name = entry[0];
				const headerValue = entry[1];
				if (!isJsonString(name) || !isJsonString(headerValue)) return [];
				return [[name, headerValue] as const];
			})
		: [];
	return { method, path, headers, body };
}

import { basename, isAbsolute } from "node:path";
import type {
	BindleDefinition,
	CollectionContext,
	CollectionTarget,
} from "@hobo/bindles";
import {
	type OpenedSecretStore,
	ownerStore,
	withoutSecretEnv,
	workloadOidcOf,
} from "@hobo/ci";
import {
	cloudflareResolverRegistry,
	createCloudflareProvider,
	guardedCloudflareTransport,
} from "@hobo/cloud-cloudflare";
import { vercelResolverRegistry } from "@hobo/cloud-vercel";
import {
	type DevRuntime,
	loadBindleDefinition,
	loadProjectCollectionTarget,
	type YardRuntime,
} from "@hobo/commands";
import type { IacProvider } from "@hobo/control-plane";
import {
	approveProviderFact,
	collectStream,
	createEventBackedRegistry,
	createInProcessCredentialBroker,
	createInProcessExecutor,
	createRegistryFromProviders,
	foldRegistryStream,
	type PlannerRegistry,
	type RegistrableProvider,
	registerProviderFact,
	type SharedHostingBudgetAuthority,
} from "@hobo/control-plane";
import {
	type CloudProvider,
	type ComponentHostEvent,
	createTrustedVault,
	type DurableEventStore,
	type EventStore,
	type HttpTransport,
	type InterfaceId,
	type ParsedComponentDescriptor,
	type ProviderDescriptor,
} from "@hobo/core";
import { createInMemoryActorHost } from "@hobo/data-cqrs";
import {
	createPulumiAutomationAdapter,
	createPulumiAutomationApiEngine,
	createPulumiCliAutomationEngine,
} from "@hobo/iac-pulumi";
import {
	createLocalStreamer,
	createManualClock,
	createRuntimeLocalComponentHost,
	createRuntimeLocalEventStore,
} from "@hobo/runtime-local";
import { REGISTRY_STREAM } from "./add-command.js";
import type { CloudflareFetch } from "./cloudflare-client.js";
import {
	refuseUnbrokeredLane,
	requireOpenSesameSurrogate,
	usesOpenSesameCredentials,
} from "./credentials-opensesame.js";
import {
	createProductionHostingExecution,
	type ProductionHostingExecutionOptions,
} from "./hosting-execution.js";
import { ownedTempDir } from "./owned-temp-dir.js";
import { ownerKeys, PULUMI_STATE_KEY } from "./owner-keys.js";
import {
	createPulumiBackedIacProvider,
	type PulumiAutomationAdapter,
} from "./pulumi-iac-provider.js";
import {
	createFetchHttpTransport,
	createResolverBackedIacProvider,
} from "./resolver-iac-provider.js";
import { withSecretRefExecution } from "./secret-ref-executor.js";
import type { FetchHandler } from "./servable-entrypoints.js";

function asFetchHandler(
	value: FetchHandler | JsonValue | undefined,
): FetchHandler | null {
	if (!(value instanceof Function)) {
		return null;
	}
	// SAFETY: Bindle entrypoint returned a fetch handler at the serve boundary.
	return value as FetchHandler;
}

import type { VercelFetch } from "@hobo/cloud-vercel/deployment-client";
import { normalizeVercelTeamId } from "@hobo/cloud-vercel/deployment-client";

export function toRegistrableProvider(
	provider: Pick<
		CloudProvider,
		"id" | "regions" | "capabilities" | "capabilityManifest"
	>,
): RegistrableProvider {
	return {
		id: provider.id,
		regions: [...provider.regions],
		capabilities: provider.capabilities,
		capabilityManifest: () => {
			const manifest = provider.capabilityManifest();
			return {
				providerId: manifest.providerId,

				// SAFETY: assertion required at this I/O or test boundary.
				published: manifest.published as Record<string, string>,
				// SAFETY: assertion required at this I/O or test boundary.
				capabilities: manifest.capabilities as {
					capabilities?: Array<JsonObject>;
				},
				// SAFETY: assertion required at this I/O or test boundary.
				cost: manifest.cost as { facts?: Array<JsonObject> },
			};
		},
	};
}

export interface DefaultYardRuntimeOptions {
	readonly projectDir?: string;

	readonly dataDir?: string;

	readonly iacAdapter?: PulumiAutomationAdapter;

	readonly env?: Record<string, string | undefined>;

	readonly vercelFetch?: VercelFetch;

	readonly cloudflareFetch?: CloudflareFetch;
}

export interface SelectIacProviderDeps {
	readonly projectDir?: string;

	readonly store: EventStore;

	readonly providers: readonly CloudProvider[];

	readonly adapter?: PulumiAutomationAdapter;

	readonly env?: Record<string, string | undefined>;

	readonly vercelFetch?: VercelFetch;

	readonly cloudflareFetch?: CloudflareFetch;

	readonly resolverTransport?: HttpTransport;

	readonly openSecretStore?: (
		projectDir: string | undefined,
	) => Promise<OpenedSecretStore | undefined>;
}

const pulumiAdaptersByStore = new WeakMap<
	EventStore,
	Map<string, PulumiAutomationAdapter>
>();

function memoizedPulumiAdapter(
	store: EventStore,
	lane: "memory" | "live",
	create: () => PulumiAutomationAdapter,
): PulumiAutomationAdapter {
	let byLane = pulumiAdaptersByStore.get(store);
	if (byLane === undefined) {
		byLane = new Map();
		pulumiAdaptersByStore.set(store, byLane);
	}
	let adapter = byLane.get(lane);
	if (adapter === undefined) {
		adapter = create();
		byLane.set(lane, adapter);
	}
	return adapter;
}

function temporaryLiveWorkDir(): string {
	const dir = ownedTempDir("hobo-pulumi-live-");
	process.stderr.write(
		`hobo: the live Pulumi lane keeps its programs and state in ${dir}, which is removed when this process ends; set HOBO_PULUMI_WORKDIR to a directory to keep them\n`,
	);
	return dir;
}

export function selectPulumiEstateAdapter(
	deps: Pick<SelectIacProviderDeps, "store" | "env" | "adapter">,
): PulumiAutomationAdapter | undefined {
	const env = deployEnvironment(deps.env);
	if (deps.adapter !== undefined) {
		const byLane = pulumiAdaptersByStore.get(deps.store) ?? new Map();
		byLane.set("memory", deps.adapter);
		pulumiAdaptersByStore.set(deps.store, byLane);
		return deps.adapter;
	}
	if (env.HOBO_PULUMI_LIVE === "1") {
		refuseUnbrokeredLane(env);
		return memoizedPulumiAdapter(deps.store, "live", () => {
			const workDir = env.HOBO_PULUMI_WORKDIR ?? temporaryLiveWorkDir();

			const useCliEngine =
				env.HOBO_PULUMI_LIVE_ENGINE === "cli" ||
				env.HOBO_PULUMI_BIN !== undefined;

			const ephemeralState = env.HOBO_PULUMI_WORKDIR === undefined;

			const kept = ownerKeys.reveal(PULUMI_STATE_KEY);
			const statePassphrase =
				kept !== undefined ? { statePassphrase: kept } : undefined;
			const engine = useCliEngine
				? createPulumiCliAutomationEngine({
						workDir,
						env,
						ephemeralState,
						...statePassphrase,

						...(env.HOBO_PULUMI_BIN !== undefined
							? { pulumiBin: env.HOBO_PULUMI_BIN }
							: undefined),
					})
				: createPulumiAutomationApiEngine({
						workDir,
						env,
						ephemeralState,
						...statePassphrase,
					});
			// SAFETY: assertion required at this I/O or test boundary.
			return createPulumiAutomationAdapter({
				engine,
			}) as PulumiAutomationAdapter;
		});
	}
	if (
		(env.CLOUDFLARE_API_TOKEN && env.CLOUDFLARE_ACCOUNT_ID) ||
		env.VERCEL_TOKEN
	) {
		return undefined;
	}
	return memoizedPulumiAdapter(
		deps.store,
		"memory",
		// SAFETY: assertion required at this I/O or test boundary.
		() => createPulumiAutomationAdapter() as PulumiAutomationAdapter,
	);
}

// domain-view: one resource's state as read from the IaC state backend (the

export interface EstateResourceState {
	readonly resource: string;
	readonly stackKey: string;
	readonly externalId: string;
	readonly status: string;
	readonly outputs: JsonObject;
}

export function readPulumiEstate(
	adapter: PulumiAutomationAdapter,
	deploymentId: string,
): readonly EstateResourceState[] {
	if (!(adapter.snapshotState instanceof Function)) {
		return [];
	}
	const snapshot = adapter.snapshotState();
	const estate: EstateResourceState[] = [];
	for (const [stackKey, state] of Object.entries(snapshot)) {
		if (!stackKey.startsWith(`${deploymentId}/`)) {
			continue;
		}
		const resources =
			// SAFETY: assertion required at this I/O or test boundary.
			(state as { resources?: JsonObject } | undefined)?.resources ?? {};
		for (const [resource, record] of Object.entries(resources)) {
			// SAFETY: assertion required at this I/O or test boundary.
			const parsed = record as {
				id?: unknown;
				status?: unknown;
				outputs?: JsonObject;
			};
			estate.push(
				Object.freeze({
					resource,
					stackKey,
					externalId: isJsonString(parsed.id)
						? parsed.id
						: `pulumi:${stackKey}`,
					status: isJsonString(parsed.status) ? parsed.status : "provisioned",
					outputs: Object.freeze({ ...parsed.outputs }),
				}),
			);
		}
	}
	return estate.sort((a, b) => a.resource.localeCompare(b.resource));
}

const DEPLOY_TOKEN_VARIABLES = [
	"VERCEL_TOKEN",
	"CLOUDFLARE_API_TOKEN",
] as const;
const OPENSESAME_SURROGATE = new RegExp(SURROGATE_PATTERN, "u");

export function deployEnvironment(
	injected?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
	const kept: NodeJS.ProcessEnv = { ...(injected ?? process.env) };
	if (injected === undefined) {
		for (const name of DEPLOY_TOKEN_VARIABLES) {
			const value = kept[name];
			if (value !== undefined && !OPENSESAME_SURROGATE.test(value))
				delete kept[name];
		}
	}

	delete kept.PULUMI_CONFIG_PASSPHRASE;
	return kept;
}

const CLOUDFLARE_RESOLVER_CREDENTIAL_REF = "hobo-token://cloudflare/api-token";
const VERCEL_RESOLVER_CREDENTIAL_REF = "hobo-token://vercel/deploy";

function hostCredentialResolver(
	locator: string,
	material: string,
): (asked: string) => Promise<string> {
	return async (asked: string): Promise<string> => {
		if (asked !== locator) {
			throw new Error(
				`unknown credential locator ${JSON.stringify(asked)}: this host answers for ${JSON.stringify(locator)} only`,
			);
		}
		return material;
	};
}

function vercelTeamIdOf(
	env: Record<string, string | undefined>,
): string | undefined {
	const named = normalizeVercelTeamId(env.VERCEL_TEAM_ID);
	if (named !== undefined) {
		if (named === "team_" || !named.startsWith("team_")) {
			throw new Error(
				"VERCEL_TEAM_ID must be the canonical team id (team_ and the rest), not a slug, a name, or a bare team_: nothing was sent to Vercel. Set VERCEL_TEAM_ID to the team_ id, or unset it to work in the token's own scope",
			);
		}
		return named;
	}
	return vercelOrgTeamIdOf(env.VERCEL_ORG_ID);
}

function vercelOrgTeamIdOf(orgId: string | undefined): string | undefined {
	const id = normalizeVercelTeamId(orgId);
	if (id === "team_") {
		throw new Error(
			'VERCEL_ORG_ID is "team_" with no id after it, so it names no team and no account: nothing was sent to Vercel. Set VERCEL_ORG_ID to the whole team id the Vercel CLI wrote (team_ and the rest), or set VERCEL_TEAM_ID',
		);
	}
	return id?.startsWith("team_") ? id : undefined;
}

function resolverBackedProviderFor(
	deps: SelectIacProviderDeps,
	env: Record<string, string | undefined>,
): IacProvider | undefined {
	const transport =
		deps.resolverTransport ?? createFetchHttpTransport(globalThis.fetch);
	const cloudflareToken = env.CLOUDFLARE_API_TOKEN;
	const cloudflareAccountId = env.CLOUDFLARE_ACCOUNT_ID;
	if (cloudflareToken && cloudflareAccountId) {
		return createResolverBackedIacProvider({
			store: deps.store,
			registry: cloudflareResolverRegistry({
				accountId: cloudflareAccountId,
				resolveCredential: hostCredentialResolver(
					CLOUDFLARE_RESOLVER_CREDENTIAL_REF,
					cloudflareToken,
				),
			}),
			transport: guardedCloudflareTransport(transport),
			credentialRef: CLOUDFLARE_RESOLVER_CREDENTIAL_REF,
		});
	}
	const vercelToken = env.VERCEL_TOKEN;
	if (vercelToken) {
		const teamId = vercelTeamIdOf(env);
		return createResolverBackedIacProvider({
			store: deps.store,
			registry: vercelResolverRegistry({
				resolveCredential: hostCredentialResolver(
					VERCEL_RESOLVER_CREDENTIAL_REF,
					vercelToken,
				),
				...(teamId !== undefined ? { teamId } : undefined),
			}),
			transport,
			credentialRef: VERCEL_RESOLVER_CREDENTIAL_REF,
		});
	}
	return undefined;
}

export function selectIacProvider(deps: SelectIacProviderDeps): IacProvider {
	const open = deps.openSecretStore;
	return withSecretRefExecution(selectDeployLane(deps), {
		open:
			open === undefined
				? () => openOwnerSecretStore(deps.env, deps.projectDir)
				: () => open(deps.projectDir),
		store: deps.store,
	});
}

async function openOwnerSecretStore(
	injected: NodeJS.ProcessEnv | undefined,
	projectDir: string | undefined,
): Promise<OpenedSecretStore | undefined> {
	if (projectDir === undefined || !isAbsolute(projectDir)) return undefined;
	const env = injected ?? process.env;
	const signIn = createTrustedVault();
	const workloadOidc = workloadOidcOf(env);
	try {
		return (
			await ownerStore("cd", signIn, {
				env: withoutSecretEnv(env),
				cwd: projectDir,
				...(workloadOidc !== undefined ? { workloadOidc } : undefined),
			})
		).opened;
	} finally {
		signIn.clear();
	}
}

function selectDeployLane(deps: SelectIacProviderDeps): IacProvider {
	const env = deployEnvironment(deps.env);
	if (usesOpenSesameCredentials(env)) requireOpenSesameSurrogate(env);
	const estateAdapter = selectPulumiEstateAdapter(deps);
	if (estateAdapter !== undefined) {
		return createPulumiBackedIacProvider({
			store: deps.store,
			providers: deps.providers,
			adapter: estateAdapter,
		});
	}
	const resolverBacked = resolverBackedProviderFor(deps, env);
	if (resolverBacked !== undefined) return resolverBacked;
	throw new Error(
		"live hosting requires an exact provider resolver configuration",
	);
}

export function createDefaultYardRuntime(
	options: DefaultYardRuntimeOptions = {},
): YardRuntime {
	const dataDir = options.dataDir ?? ownedTempDir("hobo-yard-");
	const store = createRuntimeLocalEventStore({
		dataDir,
		clock: createManualClock(),
	});
	return createYardRuntimeOverStore(options, store);
}

function createYardRuntimeOverStore(
	options: DefaultYardRuntimeOptions,
	store: ReturnType<typeof createRuntimeLocalEventStore>,
): YardRuntime {
	const cloudflare = createCloudflareProvider();
	const environment = deployEnvironment(options.env);
	const hostingBudgetRequired =
		options.iacAdapter === undefined &&
		(environment.HOBO_PULUMI_LIVE === "1" ||
			Boolean(
				environment.CLOUDFLARE_API_TOKEN && environment.CLOUDFLARE_ACCOUNT_ID,
			) ||
			Boolean(environment.VERCEL_TOKEN));
	return {
		deployment: { kind: "cloud" },
		hostingBudgetRequired,
		store,
		actorHost: createInMemoryActorHost(),
		executor: createInProcessExecutor({
			iac: selectIacProvider({
				store,
				providers: [cloudflare],
				...(options.projectDir !== undefined
					? { projectDir: options.projectDir }
					: undefined),
				...(options.iacAdapter !== undefined
					? { adapter: options.iacAdapter }
					: undefined),
				...(options.env !== undefined ? { env: options.env } : undefined),
				...(options.vercelFetch !== undefined
					? { vercelFetch: options.vercelFetch }
					: undefined),
				...(options.cloudflareFetch !== undefined
					? { cloudflareFetch: options.cloudflareFetch }
					: undefined),
			}),
		}),
		broker: createInProcessCredentialBroker(),

		registry: createEventBackedRegistry({
			store,
			streamId: REGISTRY_STREAM,
			base: createRegistryFromProviders([toRegistrableProvider(cloudflare)]),
		}),
	};
}

export interface ProductionYardRuntimeOptions
	extends DefaultYardRuntimeOptions {
	readonly dataDir: string;
	readonly nowMs: () => number;
	configureHosting(input: {
		readonly store: DurableEventStore;
		readonly defaultRegistry: PlannerRegistry;
	}): Promise<{
		readonly registry: PlannerRegistry;
		readonly authority: SharedHostingBudgetAuthority;
		readonly budgetId: string;
		readonly execution: Omit<
			ProductionHostingExecutionOptions,
			"store" | "budget" | "budgetId" | "nowMs"
		>;
	}>;
}

export type ProductionYardRuntime = YardRuntime & {
	readonly hostingController: ReturnType<
		typeof createProductionHostingExecution
	>;
	readonly close: () => void;
};

export async function createProductionYardRuntime(
	options: ProductionYardRuntimeOptions,
): Promise<ProductionYardRuntime> {
	if (!options.dataDir || !isAbsolute(options.dataDir))
		throw new Error(
			"production hosting requires an absolute persistent data directory",
		);
	const now = () => {
		const value = options.nowMs();
		if (!Number.isSafeInteger(value) || value < 0)
			throw new Error("production hosting requires a valid trusted clock");
		return value;
	};
	const store = createRuntimeLocalEventStore({
		dataDir: options.dataDir,
		clock: { now: () => new Date(now()).toISOString() },
	});
	try {
		const base = createYardRuntimeOverStore(options, store);
		const configured = await options.configureHosting({
			store,
			defaultRegistry: base.registry,
		});
		if (
			configured.authority.persistence !== "durable-cas" ||
			!configured.authority.resolve ||
			!configured.budgetId ||
			configured.execution.provider.requiresDestinationLiabilityProof !== true
		)
			throw new Error(
				"production hosting requires durable financial admission, trusted quotes and native liability verification",
			);
		const hostingController = createProductionHostingExecution({
			...configured.execution,
			store,
			budget: configured.authority,
			budgetId: configured.budgetId,
			nowMs: now,
		});
		return {
			...base,
			store,
			registry: configured.registry,
			hostingBudgetRequired: true,
			hostingBudgetAuthority: configured.authority,
			defaultHostingBudgetId: configured.budgetId,
			hostingExecution: hostingController.execution,
			hostingController,
			close: () => store.close(),
		};
	} catch (error) {
		store.close();
		throw error;
	}
}

export async function bootstrapDefaultProviders(
	runtime: { store: EventStore; registry: YardRuntime["registry"] },
	providers: readonly RegistrableProvider[] = [
		toRegistrableProvider(createCloudflareProvider()),
	],
): Promise<string[]> {
	const events = await collectStream(runtime.store, REGISTRY_STREAM);
	const fold = foldRegistryStream(events);
	let lastSeq = events.length > 0 ? (events[events.length - 1]?.seq ?? 0) : 0;
	const recorded: string[] = [];

	for (const provider of providers) {
		const facts = [];
		if (!fold.installed.has(provider.id))
			facts.push(registerProviderFact(provider));
		if (!fold.approved.has(provider.id))
			facts.push(approveProviderFact(provider.id, "yard/bootstrap"));
		if (facts.length === 0) continue;
		const appended = await runtime.store.append(REGISTRY_STREAM, facts, {
			expectedSeq: lastSeq,
			actor: { kind: "system", id: "yard/bootstrap" },
			tenant: "hobo-dev",
		});
		lastSeq = appended.appended[appended.appended.length - 1]?.seq ?? lastSeq;
		recorded.push(provider.id);
	}

	await runtime.registry.refresh?.();
	return recorded;
}

const HTTP_INCOMING_INTERFACE =
	// SAFETY: assertion required at this I/O or test boundary.
	"wasi:http/incoming-handler@0.2.0" as InterfaceId;
// SAFETY: assertion required at this I/O or test boundary.
const KV_STORE_INTERFACE = "wasi:keyvalue/store@0.2.0" as InterfaceId;

export interface DefaultDevRuntimeOptions {
	readonly greeting?: string;
}

export function createDefaultDevRuntime(
	options: DefaultDevRuntimeOptions = {},
): DevRuntime {
	const greeting = options.greeting ?? "world";
	const events: ComponentHostEvent[] = [];
	const componentHost = createRuntimeLocalComponentHost({
		appendEvent: (event) => {
			events.push(event);
		},
	});
	const streamer = createLocalStreamer();

	const component: ParsedComponentDescriptor = {
		parsed: true,
		id: "hello-bindle",
		imports: [KV_STORE_INTERFACE],
		exports: {
			[HTTP_INCOMING_INTERFACE]: {
				// SAFETY: component host table is untyped at the descriptor boundary.
				handle: (async (...args: JsonValue[]): Promise<JsonValue> => {
					const context = hostContextFrom(args[1]);
					const resolved = await context.callImport(KV_STORE_INTERFACE, "get", {
						key: "greeting",
					});
					return { status: 200, headers: [], body: `hello ${resolved}` };
				}) as ParsedComponentDescriptor["exports"][string][string],
			},
		},
	};

	const provider: ProviderDescriptor = {
		id: "local-kv",
		exports: {
			[KV_STORE_INTERFACE]: {
				get: async () => greeting,
			},
		},
	};

	return {
		componentHost,
		streamer,
		plan: {
			component,
			providers: [provider],
			links: [
				{
					componentId: "hello-bindle",
					importInterface: KV_STORE_INTERFACE,
					providerId: "local-kv",
					exportInterface: KV_STORE_INTERFACE,
				},
			],
			probe: { method: "GET", path: "/", headers: [], body: "" },
		},
		readEvents: () => events,
	};
}

export async function resolveProjectDevRuntime(
	projectDir: string,
): Promise<DevRuntime> {
	const definition = await loadBindleDefinition(projectDir);
	const entry =
		definition === null ? null : firstServableEntrypoint(definition);
	if (definition === null || entry === null) {
		return createDefaultDevRuntime();
	}

	const events: ComponentHostEvent[] = [];
	const componentHost = createRuntimeLocalComponentHost({
		appendEvent: (event) => {
			events.push(event);
		},
	});
	const streamer = createLocalStreamer();

	const component: ParsedComponentDescriptor = {
		parsed: true,
		id: definition.name,
		imports: [],
		exports: {
			[HTTP_INCOMING_INTERFACE]: {
				// SAFETY: component host table is untyped at the descriptor boundary.
				handle: (async (...args: JsonValue[]): Promise<JsonValue> => {
					const request = incomingHttpRequestFrom(args[0]);
					const fetchHandler = entry.handler();
					const response = await fetchHandler(
						new Request(`http://localhost:4000${request.path || "/"}`, {
							method: request.method,
							headers: Object.fromEntries(request.headers ?? []),
							...(request.body ? { body: request.body } : undefined),
						}),
					);
					return {
						status: response.status,
						headers: [...response.headers.entries()],
						body: await response.text(),
					};
				}) as ParsedComponentDescriptor["exports"][string][string],
			},
		},
	};

	return {
		componentHost,
		streamer,
		plan: {
			component,
			providers: [],
			links: [],
			probe: { method: "GET", path: "/", headers: [], body: "" },
		},
		readEvents: () => events,
	};
}

function firstServableEntrypoint(
	definition: BindleDefinition,
): { readonly name: string; readonly handler: () => FetchHandler } | null {
	if (!(definition.entrypoint instanceof Function)) {
		return null;
	}
	for (const [name, record] of Object.entries(definition.resources)) {
		if (record.kind !== "api" && record.kind !== "web") {
			continue;
		}
		const handler = definition.entrypoint(name);
		if (!(handler instanceof Function)) {
			continue;
		}
		const inner = handler();
		if (!(inner instanceof Function)) {
			continue;
		}
		const resolved = asFetchHandler(inner);
		if (resolved === null) {
			continue;
		}
		return { name, handler: () => resolved };
	}
	return null;
}

export function createDefaultCollectionTarget(
	projectDir?: string,
): CollectionTarget {
	const bindleId =
		projectDir !== undefined
			? basename(projectDir) || "hello-bindle"
			: "hello-bindle";
	return {
		bindleId,
		componentHost: { kind: "wasmtime", version: "46.0.1" },
		define(collect: CollectionContext): void {
			const db = collect.data("db", { paradigm: "relational" });
			collect.service("api", {
				image: "oci://registry.example.com/api@sha256:abc123",
				bind: { db },
			});
		},
	};
}

export async function resolveProjectCollectionTarget(
	projectDir: string,
): Promise<CollectionTarget> {
	const fromSource = await loadProjectCollectionTarget(projectDir);
	return fromSource ?? createDefaultCollectionTarget(projectDir);
}
