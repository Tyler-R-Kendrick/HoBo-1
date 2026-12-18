import {
	type VercelYardSpecOptions,
	vercelAdoptionVerdict,
	vercelGitDeploymentRecords,
	vercelGitDeploymentStatus,
	vercelYardSpec,
} from "@hobo/cloud-vercel";
import { createVercelClient } from "@hobo/cloud-vercel/deployment-client";
import { configureYard } from "@hobo/iac-alchemy/yard";
import { isProviderYard, type ProviderYard } from "@hobo/stations/yard";
import {
	type ComposedYardOptions,
	composeYard,
	type YardConfig,
	yard as yardCatalog,
} from "@hobo/yards/catalog";
import type { ResourceLike } from "alchemy/Resource";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
	VercelAlias,
	type VercelAliasProps,
	type VercelCloudProviderOptions,
	VercelCloudProviders,
	VercelProject,
	type VercelProjectProps,
	VercelServiceDeployment,
	type VercelServiceDeploymentProps,
} from "./provider/index.js";

export {
	blob,
	cron,
	delayedQueue,
	edgeConfig,
	edgeFunction,
	gitFunction,
	project,
	queue,
	sandboxHost,
	schedule,
	staticDeployment,
	type VercelBlobSlotOptions,
	type VercelCronSlotOptions,
	type VercelEdgeConfigSlotOptions,
	type VercelEdgeFunctionSlotOptions,
	type VercelGitFunctionSlotOptions,
	type VercelProjectSlotOptions,
	type VercelQueueSlotOptions,
	type VercelSandboxHostSlotOptions,
	type VercelScheduleSlotOptions,
	type VercelStaticDeploySlotOptions,
} from "@hobo/cloud-vercel";

export const PROVIDER_ID = "vercel";

export const DEFAULT_VERCEL_YARD_NAME = "vercel";

export interface VercelYardOptions
	extends ComposedYardOptions,
		VercelYardSpecOptions {
	readonly bindings?: YardConfig["bindings"];
	readonly runtime?: VercelCloudProviderOptions;
}

export class VercelYardRuntime extends Context.Service<
	VercelYardRuntime,
	VercelCloudProviderOptions
>()("Hobo/VercelYardRuntime") {}

function resourceMapping<Props, R extends ResourceLike, Services>(
	resourceType: string,
	declare: (name: string, props: Props) => Effect.Effect<R, never, Services>,
) {
	return Object.freeze({
		resourceTypes: [resourceType],
		operations: [],
		annotations: [],
		bindsEntrypoint: true,
		build(input: {
			readonly declaration: { readonly name: string };
			readonly entrypoint?: Props | undefined;
		}) {
			return Effect.gen(function* () {
				if (input.entrypoint === undefined)
					return yield* Effect.die(
						new TypeError(
							"The Vercel primitive needs its deployment properties.",
						),
					);
				const primary = yield* declare(
					input.declaration.name,
					input.entrypoint,
				);
				return {
					primary,
					resources: [primary],
					boundDependencies: [],
					boundEntrypoint: input.entrypoint,
				};
			});
		},
	});
}

const gitService = Object.freeze({
	...resourceMapping(
		"Hobo.VercelServiceDeployment",
		(name: string, props: VercelServiceDeploymentProps) =>
			VercelServiceDeployment(name, props),
	),
	createClient: createVercelClient,
	deploymentRecords: vercelGitDeploymentRecords,
	deploymentStatus: vercelGitDeploymentStatus,
	adoptionVerdict: vercelAdoptionVerdict,
});

const mappings = Object.freeze({
	api: gitService,
	service: gitService,
	project: resourceMapping(
		"Hobo.VercelProject",
		(name: string, props: VercelProjectProps) => VercelProject(name, props),
	),
	domain: resourceMapping(
		"Hobo.VercelAlias",
		(name: string, props: VercelAliasProps) => VercelAlias(name, props),
	),
});

const issued = new WeakSet<ProviderYard>();

export function relayServiceOf(yard: ProviderYard | undefined) {
	return isProviderYard(yard) &&
		issued.has(yard) &&
		yard.mappings.service === gitService
		? gitService
		: undefined;
}

export function Catalog(options: Omit<VercelYardOptions, "runtime"> = {}) {
	const { bindings, ...settings } = options;
	return bindings === undefined
		? composeYard(DEFAULT_VERCEL_YARD_NAME, vercelYardSpec(settings), settings)
		: yardCatalog(settings.name ?? DEFAULT_VERCEL_YARD_NAME, {
				...settings,
				provider: PROVIDER_ID,
				bindings,
			});
}

export function Yard(options: VercelYardOptions = {}) {
	const { runtime, ...settings } = options;
	const yard = configureYard(Catalog(settings), {
		mappings,
		providers: () =>
			runtime
				? VercelCloudProviders(runtime)
				: Layer.unwrap(Effect.map(VercelYardRuntime, VercelCloudProviders)),
	});
	issued.add(yard);
	return yard;
}
