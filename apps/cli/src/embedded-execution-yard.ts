import { resolve } from "node:path";
import type { AlchemyPrimitiveGraph } from "@hobo/iac-alchemy/bindle-contract";
import { LOCAL_HOST_PROVIDER_ID } from "@hobo-labs/engine/matching/broker";
import type { ProviderYard } from "@hobo-labs/platform-sdk/orchestration";
import { configureYard } from "@hobo-labs/platform-sdk/provisioning/alchemy/yard";
import { yard as yardCatalog } from "@hobo-labs/sdk/primitives/yards";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import {
	isResourceOfType,
	Resource,
	type ResourceClass,
	type ResourceLike,
} from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { defaultHoboHome } from "./bare-metal-yard.js";
import {
	readLocalDeployment,
	stopLocalDeploymentLease,
} from "./local-deployment.js";
import { fingerprintLocalDeployment } from "./local-deployment-fingerprint.js";
import {
	OCI_PROVIDER_ID,
	WASM_SANDBOX_PROVIDER_ID,
} from "./runtime-catalog.js";

const nativeProviders = {
	local: LOCAL_HOST_PROVIDER_ID,
	wasm: WASM_SANDBOX_PROVIDER_ID,
	oci: OCI_PROVIDER_ID,
} as const;
type NativeHost = keyof typeof nativeProviders;
interface LocalServiceProps {
	readonly projectDir: string;
	readonly hoboHome: string;
	readonly bindleName: string;
	readonly componentHost: NativeHost;
	readonly workloadDigest: `sha256:${string}`;
}
interface LocalServiceOutput {
	readonly leaseId: string;
	readonly primaryUrl: string;
}
type EmbeddedService = Resource<
	"Hobo.EmbeddedService",
	LocalServiceProps,
	LocalServiceOutput
>;
const EmbeddedService: ResourceClass<EmbeddedService> =
	Resource<EmbeddedService>("Hobo.EmbeddedService");
const nativeHosts = new WeakMap<ProviderYard, NativeHost>();

export function embeddedExecutionYard(
	name: string,
	host: NativeHost,
	projectDir = process.cwd(),
	hoboHome = defaultHoboHome(),
) {
	const http = {
		resourceTypes: [EmbeddedService.Type],
		operations: [],
		annotations: ["hobo:env", "hobo:session-replay"],
		bindsEntrypoint: true,
		validateGraph(graph: AlchemyPrimitiveGraph<unknown>) {
			if (
				Object.values(graph.nodes).some(
					({ declaration }) =>
						!["web", "api", "service"].includes(declaration.kind),
				)
			)
				throw new TypeError(
					"An embedded HTTP Yard can map only web, api and service components",
				);
		},
		build: <Entry>({
			bindleName,
			entrypoint,
			dependencies,
			priorPrimitives,
		}: {
			readonly bindleName: string;
			readonly entrypoint?: Entry;
			readonly dependencies?: Readonly<Record<string, ResourceLike>>;
			readonly priorPrimitives?: Readonly<Record<string, ResourceLike>>;
		}) =>
			Effect.gen(function* () {
				const boundDependencies = Object.keys(dependencies ?? {});
				const bound =
					entrypoint === undefined
						? { boundDependencies }
						: { boundDependencies, boundEntrypoint: entrypoint };
				const first = Object.entries(priorPrimitives ?? {}).find(
					([, resource]) => isResourceOfType(resource, EmbeddedService.Type),
				);
				if (first)
					return {
						primary: first[1],
						resources: [],
						sharedPrimitive: first[0],
						...bound,
					};
				const service = yield* EmbeddedService(bindleName, {
					projectDir: resolve(projectDir),
					hoboHome: resolve(hoboHome),
					bindleName,
					componentHost: host,
					workloadDigest: yield* Effect.promise(() =>
						fingerprintLocalDeployment(projectDir, hoboHome),
					),
				});
				return {
					primary: service,
					resources: [service],
					...bound,
				};
			}),
	};
	const yard = configureYard(
		yardCatalog(name, {
			provider: nativeProviders[host],
			componentHosts: ["local", "wasm", "oci"],
		}),
		{
			mappings: { api: http, service: http, web: http },
			providers: () =>
				Provider.succeed(EmbeddedService, {
					read: ({ olds, output }) =>
						Effect.tryPromise(async () => {
							if (!output) return undefined;
							const current = await readLocalDeployment(olds.projectDir);
							return current?.leaseId === output.leaseId ? output : undefined;
						}),
					diff: ({ olds, news }) =>
						Effect.succeed(
							isResolved(news) &&
								(olds.projectDir !== news.projectDir ||
									olds.hoboHome !== news.hoboHome ||
									olds.componentHost !== news.componentHost)
								? { action: "replace" as const, deleteFirst: true }
								: undefined,
						),
					reconcile: ({ news, output }) =>
						Effect.tryPromise(async () => {
							const { deployEmbeddedService } = await import(
								"./broker-up-command.js"
							);
							return deployEmbeddedService(news, output?.leaseId ?? null);
						}),
					delete: ({ olds, output }) =>
						olds && output
							? Effect.tryPromise(() =>
									stopLocalDeploymentLease(olds.projectDir, output.leaseId),
								)
							: Effect.void,
				}),
		},
	);
	nativeHosts.set(yard, host);
	return yard;
}

export function embeddedHostOf(yard: ProviderYard) {
	return nativeHosts.get(yard);
}
