import {
	AWS_LAMBDA_PRODUCT_ID,
	AWS_PROVIDER_ID,
	awsResolverRegistry,
} from "@hobo/cloud-aws";
import {
	AZURE_CONTAINER_APPS_PRODUCT_ID,
	AZURE_PROVIDER_ID,
	azureResolverRegistry,
} from "@hobo/cloud-azure";
import {
	CLOUDFLARE_PROVIDER_ID,
	CLOUDFLARE_WORKERS_PRODUCT_ID,
	cloudflareResolverRegistry,
} from "@hobo/cloud-cloudflare";
import {
	GCP_CLOUD_RUN_JOB_PRODUCT_ID,
	GCP_CLOUD_RUN_PRODUCT_ID,
	GCP_PROVIDER_ID,
	gcpResolverRegistry,
} from "@hobo/cloud-gcp";
import {
	KUBERNETES_DEPLOYMENT_PRODUCT_ID,
	KUBERNETES_PROVIDER_ID,
	kubernetesResolverRegistry,
} from "@hobo/cloud-kubernetes";
import { isProviderYard, type ProviderYard, providerKey } from "@hobo/yards";
import { z } from "zod";

const kubernetes = z.object({
	apiServerUrl: z.url({ protocol: /^https$/u }).refine((value) => {
		if (!URL.canParse(value)) return false;
		const url = new URL(value);
		return url.href === `${url.origin}/`;
	}),
});
const gcp = z.object({ projectId: z.string().min(1) });
const azure = z.object({
	subscriptionId: z.string().min(1),
	resourceGroup: z.string().min(1),
});
const aws = z.object({ region: z.string().min(1) });
const cloudflare = z.object({ accountId: z.string().min(1) });

export const prebuiltNativeOptions = z.union([
	kubernetes.strict(),
	gcp.strict(),
	azure.strict(),
	aws.strict(),
	cloudflare.strict(),
]);
type Scope = z.infer<typeof prebuiltNativeOptions>;

type Registry = Pick<ReturnType<typeof kubernetesResolverRegistry>, "get">;

export type PrebuiltRegistry = (
	resolveCredential: (ref: string) => Promise<string>,
	resolveFields: (ref: string) => Promise<Readonly<Record<string, string>>>,
) => Registry;

export type PrebuiltProvider = Readonly<{
	providerId: string;
	products: readonly string[];
	registry: (yard: ProviderYard) => PrebuiltRegistry;
}>;

function providerScope<Fields extends Record<string, z.ZodType>>(
	yard: ProviderYard,
	schema: z.ZodObject<Fields>,
	options?: Scope,
) {
	if (!options) return schema.parse(yard.properties);
	for (const [key, value] of Object.entries(options)) {
		if (Object.hasOwn(yard.properties, key) && yard.properties[key] !== value)
			throw new Error(
				"Native provider configuration conflicts with its registered Yard.",
			);
	}
	return schema.strict().parse(options);
}

type Workload =
	| "deployment"
	| "serviceId"
	| "jobId"
	| "containerApp"
	| "lambda"
	| "worker";
type ProviderFactory = (
	yard: ProviderYard,
	options?: Scope,
) => PrebuiltRegistry;
const providers: readonly {
	providerId: string;
	products: readonly [string, Workload][];
	registry(yard: ProviderYard, options?: Scope): PrebuiltRegistry;
}[] = [
	{
		providerId: KUBERNETES_PROVIDER_ID,
		products: [[KUBERNETES_DEPLOYMENT_PRODUCT_ID, "deployment"]],
		registry(yard, options) {
			const scope = providerScope(yard, kubernetes, options);
			return (resolveCredential) =>
				kubernetesResolverRegistry({ ...scope, resolveCredential });
		},
	},
	{
		providerId: GCP_PROVIDER_ID,
		products: [
			[GCP_CLOUD_RUN_PRODUCT_ID, "serviceId"],
			[GCP_CLOUD_RUN_JOB_PRODUCT_ID, "jobId"],
		],
		registry(yard, options) {
			const scope = providerScope(yard, gcp, options);
			return (resolveCredential) =>
				gcpResolverRegistry({ ...scope, resolveCredential });
		},
	},
	{
		providerId: AZURE_PROVIDER_ID,
		products: [[AZURE_CONTAINER_APPS_PRODUCT_ID, "containerApp"]],
		registry(yard, options) {
			const scope = providerScope(yard, azure, options);
			return (resolveCredential) =>
				azureResolverRegistry({ ...scope, resolveCredential });
		},
	},
	{
		providerId: AWS_PROVIDER_ID,
		products: [[AWS_LAMBDA_PRODUCT_ID, "lambda"]],
		registry(yard, options) {
			const scope = providerScope(yard, aws, options);
			return (_, resolveFields) =>
				awsResolverRegistry({
					...scope,
					nowMs: Date.now,
					async resolveCredential(ref) {
						const { accessKeyId, secretAccessKey, sessionToken } =
							await resolveFields(ref);
						if (!accessKeyId || !secretAccessKey)
							throw new Error("Missing scoped Lambda credentials.");
						return sessionToken
							? { accessKeyId, secretAccessKey, sessionToken }
							: { accessKeyId, secretAccessKey };
					},
				});
		},
	},
	{
		providerId: CLOUDFLARE_PROVIDER_ID,
		products: [[CLOUDFLARE_WORKERS_PRODUCT_ID, "worker"]],
		registry(yard, options) {
			const scope = providerScope(yard, cloudflare, options);
			return (resolveCredential) =>
				cloudflareResolverRegistry({ ...scope, resolveCredential });
		},
	},
];

export const prebuiltNativeProducts = Object.freeze(
	providers.flatMap(({ providerId, products }) =>
		products.map(([productId]) => Object.freeze({ providerId, productId })),
	),
);

export function createPrebuiltCatalog(
	extensions: readonly PrebuiltProvider[] = [],
) {
	const catalog = new Map<string, Map<string, ProviderFactory>>();
	const ids = new Set<string>();
	function register(
		providerId: string,
		productId: string,
		factory: ProviderFactory,
	) {
		const key = providerKey(providerId);
		if (!key || !productId || ids.has(productId))
			throw new Error("Ambiguous prebuilt product.");
		ids.add(productId);
		const products = catalog.get(key) ?? new Map<string, ProviderFactory>();
		products.set(productId, factory);
		catalog.set(key, products);
	}
	for (const provider of providers)
		for (const [product] of provider.products)
			register(provider.providerId, product, provider.registry);
	for (const { providerId, products, registry } of extensions) {
		if (!products.length || !(registry instanceof Function))
			throw new Error("Incomplete prebuilt registry.");
		for (const productId of products)
			register(providerId, productId, (yard, options) => {
				if (options)
					throw new Error("Plugin scope must come from its registered Yard.");
				return registry(yard);
			});
	}
	return (yard: ProviderYard, options?: Scope): PrebuiltRegistry => {
		if (!isProviderYard(yard))
			throw new Error("A prebuilt registry requires an executable Yard.");
		const key = providerKey(yard.providerId);
		const products = catalog.get(key);
		if (!products)
			throw new Error("Supply the SDK resolver registry for this native Yard.");
		const eligible = new Map<string, PrebuiltRegistry>();
		for (const { productId } of yard.bindings) {
			if (!productId) continue;
			const factory = products.get(productId);
			if (!factory) continue;
			if (eligible.has(productId))
				throw new Error("Ambiguous prebuilt product in the native Yard.");
			eligible.set(productId, factory(yard, options));
		}
		return (token, fields) => ({
			get(id) {
				const resolver = eligible.get(id)?.(token, fields).get(id);
				if (
					resolver?.productId === id &&
					providerKey(resolver.providerId) === key &&
					resolver.read instanceof Function &&
					resolver.reconcile instanceof Function
				)
					return resolver;
				return undefined;
			},
		});
	};
}

export const prebuiltCatalog = createPrebuiltCatalog();

const workloads = new Map(providers.flatMap((provider) => provider.products));

export function nativeWorkload(productId: string) {
	return workloads.get(productId);
}

export function prebuiltAlchemyMapping(
	mapping:
		| {
				readonly bindsEntrypoint: boolean;
				readonly resourceTypes: readonly string[];
				readonly annotations: readonly string[];
		  }
		| undefined,
	product: {
		readonly primitive: string;
		readonly kind: string;
		readonly port?: number | undefined;
	},
) {
	const container = product.primitive === "container";
	return (
		mapping?.bindsEntrypoint === false &&
		mapping.resourceTypes.length > 0 &&
		!mapping.resourceTypes.some((type) => type.startsWith("Command.")) &&
		mapping.annotations.includes(
			container ? "hobo:dependency" : "hobo:prebuilt",
		) &&
		(!container || (product.kind === "oci" && !!product.port))
	);
}
