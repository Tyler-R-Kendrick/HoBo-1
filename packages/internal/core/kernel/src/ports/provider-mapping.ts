import { type JsonObject, parseJsonObject } from "../json.js";
import {
	AUTH_SCHEMA,
	CAPABILITIES_SCHEMA,
	COST_SCHEMA,
	canonicalJson,
	digestRef,
	MANIFEST_INDEX_SCHEMA,
	MANIFEST_PATHS,
	MANIFEST_SCHEMA,
	stableDigest,
} from "./capability-manifest.js";
import type {
	BuildSpec,
	CloudProvider,
	CostSignal,
	Match,
	PortRequest,
	PublishedManifestDocuments,
	ResourcePlan,
} from "./cloud-provider.js";
import {
	IAC_PROGRAM_API_VERSION,
	IAC_PROGRAM_KIND,
	IAC_PROVIDER,
	type IacProgram,
	type IacResource,
} from "./iac-program.js";

type FeatureSet = {
	readonly port: string;
	readonly features: readonly string[];
};

type Mapping = FeatureSet & {
	readonly resourceClass: string;
	readonly providerService: string;
};

export function matchPortFeatures(
	mapping: FeatureSet,
	request: PortRequest,
): Match {
	if (request.port !== mapping.port) return { kind: "none" };
	const missing = (request.features ?? []).filter(
		(feature) => !mapping.features.includes(feature),
	);
	return missing.length === 0 ? { kind: "full" } : { kind: "partial", missing };
}

export function featureMatcher(mapping: FeatureSet) {
	const snapshot = { port: mapping.port, features: [...mapping.features] };
	return Object.assign(
		(request: PortRequest) => matchPortFeatures(snapshot, request),
		{
			acceptsFeatureReplay: (port: string, features: readonly string[]) =>
				port === snapshot.port &&
				features.length === snapshot.features.length &&
				features.every((feature) => snapshot.features.includes(feature)) &&
				snapshot.features.every((feature) => features.includes(feature)),
		},
	);
}

export function bindProviderCapabilities<Key extends string, Cost>(
	classes: Readonly<Record<Key, Mapping>>,
	keys: readonly Key[],
	estimateCost: (key: Key) => Cost,
) {
	const byPort = new Map<string, Mapping>();
	const capabilities = keys.map((key) => {
		const mapping = classes[key];
		if (byPort.has(mapping.port)) {
			throw new Error(`Duplicate provider port ${mapping.port}`);
		}
		byPort.set(mapping.port, mapping);
		return {
			port: mapping.port,
			satisfies: featureMatcher(mapping),
			estimateCost(_request: PortRequest) {
				return estimateCost(key);
			},
		};
	});
	return {
		capabilities,
		mappingFor(port: string) {
			return byPort.get(port);
		},
	};
}

export function createPublishedProvider<Key extends string, Result>(input: {
	readonly id: string;
	readonly name: string;
	readonly regions: readonly string[];
	readonly published: PublishedManifestDocuments;
	readonly classes: Readonly<Record<Key, Mapping>>;
	readonly keys: readonly Key[];
	readonly estimateCost: (key: Key) => CostSignal;
	readonly realize: (plan: ResourcePlan) => Result;
}): Omit<CloudProvider, "realize"> & { realize(plan: ResourcePlan): Result } {
	const { id, name, published, realize } = input;
	const { capabilities, mappingFor } = bindProviderCapabilities(
		input.classes,
		input.keys,
		input.estimateCost,
	);
	return {
		id,
		regions: [...input.regions],
		capabilities,
		realize(plan) {
			return realize(plan);
		},
		capabilityManifest() {
			return {
				providerId: id,
				published,
				capabilities: parseJsonObject(
					published[MANIFEST_PATHS.capabilities] ?? "{}",
				),
				auth: parseJsonObject(published[MANIFEST_PATHS.auth] ?? "{}"),
				cost: parseJsonObject(published[MANIFEST_PATHS.cost] ?? "{}"),
			};
		},
		client(port, outputs) {
			const mapping = mappingFor(port);
			if (!mapping) {
				throw new Error(`${name} provider has no client for port ${port}`);
			}
			return {
				port,
				resourceClass: mapping.resourceClass,
				providerService: mapping.providerService,
				bindings: outputs,
			};
		},
	};
}

type MonthlyRate = {
	readonly sku: string;
	readonly unit: string;
	readonly marginalPrice: string;
	readonly included: number;
};

export function monthlyRate(fact: MonthlyRate) {
	return {
		sku: fact.sku,
		unit: fact.unit,
		marginalPrice: fact.marginalPrice,
		freeTier: { unit: fact.unit, included: fact.included, reset: "monthly" },
	};
}

export function estimateNonzeroMonthlyRate(fact: MonthlyRate): CostSignal {
	const { sku, unit, marginalPrice, freeTier } = monthlyRate(fact);
	return {
		currency: "USD",
		sku,
		unit,
		marginalPrice,
		pricingStatus: /^0(?:\.0+)?$/u.test(marginalPrice) ? "unknown" : "estimate",
		freeTier,
	};
}

export type ManifestBundle = ReturnType<typeof publishManifestBundle>;

export function publishManifestBundle(
	providerId: string,
	capabilities: JsonObject,
	auth: JsonObject,
	cost: JsonObject,
	executionHostSchema?: string,
) {
	const documents = [
		{
			path: MANIFEST_PATHS.capabilities,
			schema: CAPABILITIES_SCHEMA,
			digest: stableDigest(capabilities),
		},
		{
			path: MANIFEST_PATHS.auth,
			schema: AUTH_SCHEMA,
			digest: stableDigest(auth),
		},
		{
			path: MANIFEST_PATHS.cost,
			schema: COST_SCHEMA,
			digest: stableDigest(cost),
		},
	];
	const index = {
		schema: MANIFEST_INDEX_SCHEMA,
		providerId,
		manifestSchema: MANIFEST_SCHEMA,
		...(executionHostSchema === undefined
			? undefined
			: { executionHostSchema }),
		documents,
	};
	return {
		[MANIFEST_PATHS.index]: canonicalJson(index),
		[MANIFEST_PATHS.capabilities]: canonicalJson(capabilities),
		[MANIFEST_PATHS.auth]: canonicalJson(auth),
		[MANIFEST_PATHS.cost]: canonicalJson(cost),
	};
}

export function publishMappedManifest<Key extends string>(input: {
	providerId: string;
	regions: readonly string[];
	ports: readonly Key[];
	classes: Readonly<Record<Key, Mapping>>;
	rates: Readonly<Record<Key, MonthlyRate>>;
	transcribedOn: string;
	status?: (rate: MonthlyRate) => "estimate" | "unknown";
	auth: { mode: string; tokenAudience: string; exchange: string };
}): ManifestBundle {
	const {
		providerId,
		regions,
		ports,
		classes,
		rates,
		transcribedOn,
		status,
		auth,
	} = input;
	const capabilitiesDocument = {
		schema: CAPABILITIES_SCHEMA,
		providerId,
		equivalenceClasses: ports.map((port) => {
			const mapping = classes[port];

			return {
				class: port,
				...mapping,
				features: [...mapping.features],
			};
		}),
		capabilities: ports.map((port) => {
			const mapping = classes[port];
			return {
				port: mapping.port,
				interface: `hobo:${mapping.port}/${mapping.resourceClass}`,
				version: "0.1.0",
				stability: "preview",
				features: [...mapping.features],
				regions: [...regions],
				resourceClass: mapping.resourceClass,
				providerService: mapping.providerService,
			};
		}),
	};

	const authDocument = {
		schema: AUTH_SCHEMA,
		providerId,
		...auth,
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
		facts: ports.map((port) => {
			const mapping = classes[port];
			const fact = rates[port];
			return {
				port: mapping.port,
				...monthlyRate(fact),
				...(status ? { pricingStatus: status(fact) } : undefined),
				source: {
					type: "declared-provider",
					documentRef: digestRef(`cost:${providerId}:${fact.sku}`),

					transcribedOn,
				},
			};
		}),
	};
	return publishManifestBundle(
		providerId,
		capabilitiesDocument,
		authDocument,
		costDocument,
	);
}

export function createResourceRealizer<ResourceClass extends string>(input: {
	provider: string;
	target: string;
	resolveEquivalence: (
		port: string,
	) => Mapping & { resourceClass: ResourceClass };
	outputs: Readonly<
		Record<NoInfer<ResourceClass>, readonly [string, ...string[], "binding"]>
	>;
}) {
	const { provider, target, resolveEquivalence } = input;
	const outputs = input.outputs;
	function mergeOptions(options: ResourcePlan["options"] = []): JsonObject {
		const merged = {};
		for (const block of options) {
			if (block.providerId !== target) {
				continue;
			}
			Object.assign(merged, block.options);
		}
		return merged;
	}

	function buildResource(
		plan: ResourcePlan,
		withBindRefs: boolean,
	): IacResource {
		const mapping = resolveEquivalence(plan.port);
		const resourceClass = mapping.resourceClass;
		const bindings = (plan.deps ?? []).map((dep) =>
			withBindRefs
				? { resource: dep, ref: `\${resources.${dep}.outputs.binding}` }
				: { providerResourceId: dep },
		);

		const inputs = {
			port: plan.port,
			providerService: mapping.providerService,
			features: [...mapping.features],
			options: mergeOptions(plan.options),
			bindings,
			...(plan.region === undefined ? undefined : { region: plan.region }),
		};

		return {
			name: plan.name,
			type: resourceClass,
			provider,
			inputs,
			outputs: [...(outputs[resourceClass] ?? ["binding"])],
		};
	}

	function buildSpecFor(plan: ResourcePlan): BuildSpec | undefined {
		if (!plan.build) {
			return undefined;
		}
		return {
			kind: "hobo.build-spec/v1",
			artifacts: [
				{
					id: plan.build.artifactId,
					source: plan.build.source,
					target: plan.build.target,
				},
			],
		};
	}

	function primaryRef(resource: IacResource): string {
		const output = resource.outputs[0] ?? "binding";
		return `\${resources.${resource.name}.outputs.${output}}`;
	}

	function realizeResourcePlan(plan: ResourcePlan): {
		iac: IacProgram;
		build?: BuildSpec;
	} {
		const resource = buildResource(plan, false);
		const deploymentId = plan.deploymentId ?? plan.name;
		const iac: IacProgram = {
			apiVersion: IAC_PROGRAM_API_VERSION,
			kind: IAC_PROGRAM_KIND,
			provider: IAC_PROVIDER,
			deploymentId,
			stack: `${provider}/${deploymentId}`,
			resources: [resource],
			stackOutputs: { [`${plan.name}.endpoint`]: primaryRef(resource) },
		};
		const build = buildSpecFor(plan);
		return build ? { iac, build } : { iac };
	}

	function realizeResourcePlans(
		plans: ResourcePlan[],
		options: { deploymentId?: string } = {},
	): { iac: IacProgram; build?: BuildSpec } {
		if (plans.length === 0) {
			throw new Error("cannot realize an empty deployment plan");
		}
		const resources = plans.map((plan) => buildResource(plan, true));
		const deploymentId = options.deploymentId ?? `hello-bindle-${provider}`;
		const first = resources[0];
		if (first === undefined) {
			throw new Error("cannot realize an empty deployment plan");
		}
		const iac: IacProgram = {
			apiVersion: IAC_PROGRAM_API_VERSION,
			kind: IAC_PROGRAM_KIND,
			provider: IAC_PROVIDER,
			deploymentId,
			stack: `${provider}/${deploymentId}`,
			resources,
			stackOutputs: { endpoint: primaryRef(first) },
		};
		const artifacts = plans.flatMap(
			(plan) => buildSpecFor(plan)?.artifacts ?? [],
		);
		return artifacts.length > 0
			? { iac, build: { kind: "hobo.build-spec/v1", artifacts } }
			: { iac };
	}
	return { mergeOptions, realizeResourcePlan, realizeResourcePlans };
}

export {
	type SlotCatalog,
	slotProduct,
	type YardBindingRow,
	yardBindingRows,
} from "./slot-product.js";
export {
	createYardEventFold,
	type NormalizedYardEvent,
	type YardSignal,
} from "./yard-event-fold.js";

export function isProviderImplementationId(id: string): boolean {
	return /^[a-zA-Z0-9@][a-zA-Z0-9@._/-]*\/v[1-9][0-9]*$/u.test(id);
}

export type { DomainView, WireFields } from "./provider-wire.js";
