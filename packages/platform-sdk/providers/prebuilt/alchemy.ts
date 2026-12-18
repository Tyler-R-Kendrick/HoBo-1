import {
	type BindleRequirements,
	bindle,
	emptyBindleRequirements,
} from "@hobo/bindles";
import { digestHex, parseDigest, sha256Digest } from "@hobo/cd-core/artifacts";
import { canonicalJson } from "@hobo/core";
import { cloneAsJson } from "@hobo/core/json";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy/bindle";
import type {
	AlchemyPrimitiveMapper,
	BindleForAlchemy,
} from "@hobo/iac-alchemy/bindle-contract";
import {
	type PrebuiltLayer,
	type PrebuiltProviders,
	type PrebuiltResources,
	type PrebuiltState,
	prebuiltResource,
} from "@hobo/iac-alchemy/prebuilt";
import { yardBindingRowKey } from "@hobo/manifest-bindings";
import { isProviderYard, type ProviderYard } from "@hobo/yards";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { z } from "zod";
import { type ApplicationBundle, applicationKind } from "./application.js";
import { verifyYardRelease } from "./artifact.js";
import { prebuiltAlchemyMapping } from "./catalog.js";
import type { YardDelivery, YardObservation, YardRelease } from "./contract.js";

export class PrebuiltApplication extends Context.Service<
	PrebuiltApplication,
	ApplicationBundle
>()("hobo/cd/PrebuiltApplication") {}

type ReadAccess = Pick<YardRelease, "credentials" | "http" | "signal" | "camp">;

type Readback = (
	resources: PrebuiltResources,
	primaryFqn: string,
	access: ReadAccess,
) => YardObservation | undefined | Promise<YardObservation | undefined>;

type Mapping<Services> = AlchemyPrimitiveMapper<
	unknown,
	BindleRequirements,
	Services | PrebuiltApplication
>;
type ConfiguredYard<Services extends PrebuiltProviders> = ProviderYard<
	Readonly<Record<string, Mapping<Services>>>,
	PrebuiltLayer<Services>
>;

const discovery = z.object({
	primitive: z.string().min(1),
	kind: applicationKind,
	port: z.int().min(1).max(65535).optional(),
	physicalIdAttribute: z.string().min(1).optional(),
});
export const alchemyYardProduct = discovery.strict().extend({
	productId: z.string().min(1),
	readback: z.custom<Readback>((value) => value instanceof Function).optional(),
});
export type AlchemyYardProduct = Readonly<z.infer<typeof alchemyYardProduct>>;

const physicalId = z.string().min(1);
const observation = z.object({
	physicalId,
	artifactDigest: z.string().refine(parseDigest),
	ready: z.boolean(),
});
const status = observation.omit({ physicalId: true });
function identifier(product: AlchemyYardProduct) {
	const key = product.physicalIdAttribute ?? "physicalId";
	return z.object({ [key]: physicalId }).transform((fields) => fields[key]);
}
const pinnedImage = z
	.string()
	.max(1024)
	.regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*@sha256:[0-9a-f]{64}$/u);

function application(
	release: YardRelease,
	product: AlchemyYardProduct,
	name: string,
): BindleForAlchemy<unknown, BindleRequirements> {
	if (product.primitive === "container") {
		const image = pinnedImage.parse(release.image);
		if (!image.endsWith(`@${release.artifactDigest}`) || !product.port)
			throw new Error(
				"The Yard container needs the exact image digest and a private port.",
			);
		const endpoints = { http: { port: product.port } };
		return bindle(name, (b) => ({ app: b.container({ image, endpoints }) }));
	}
	const kind = product.primitive;
	return {
		name,
		requirements: emptyBindleRequirements(),
		edges: [],
		entrypoint: () => undefined,
		resources: {
			app: {
				kind,
				name: "app",
				stableId: `${kind}:app`,
				declaredAllow: [],
				dependsOn: [],
				annotations: [
					{
						provider: "hobo",
						option: "prebuilt",
						config: {
							kind: product.kind,
							artifactDigest: release.artifactDigest,
						},
					},
				],
			},
		},
	};
}

async function readLive(
	resources: PrebuiltResources,
	saved: { fqn: string; physicalId: string },
	product: AlchemyYardProduct,
	resourceTypes: readonly string[],
	{ credentials, http, signal, camp }: ReadAccess,
) {
	const primary = resources.find((row) => row.fqn === saved.fqn);
	if (
		!primary ||
		resources.some(
			(row) =>
				!resourceTypes.includes(row.resourceType) ||
				row.status === "missing" ||
				row.status === "skipped",
		)
	)
		throw new Error("Incomplete or foreign Alchemy Yard state.");
	const identity = identifier(product).safeParse(primary.actual);
	if (!identity.success || identity.data !== saved.physicalId)
		throw new Error("The managed Alchemy resource changed identity.");
	signal.throwIfAborted();
	if (!product.readback) {
		const observed = status.safeParse(primary.actual);
		if (!observed.success)
			throw new Error(
				"The provider could not verify artifact identity and readiness.",
			);
		return { physicalId: identity.data, ...observed.data };
	}
	const value = await product.readback(resources, saved.fqn, {
		credentials,
		signal,
		camp,
		http: async (request) => {
			signal.throwIfAborted();
			if (request.method !== "GET" && request.method !== "HEAD")
				throw new Error(
					"Alchemy Yard observation requires read-only requests.",
				);
			return http(request);
		},
	});
	const observed = observation.safeParse(value);
	if (!observed.success || observed.data.physicalId !== saved.physicalId)
		throw new Error(
			"The Alchemy provider did not verify the managed application identity.",
		);
	return observed.data;
}

function operation<Services extends PrebuiltProviders>(
	release: YardRelease,
	product: AlchemyYardProduct,
	yard: ConfiguredYard<Services>,
	mapping: Mapping<Services>,
	state: PrebuiltState,
) {
	const owner = verifyYardRelease(release, yard, product.productId, [
		product.kind,
	]);
	const name = `hobo-${digestHex(owner)}`;
	const declaration = application(release, product, name);
	const mapped = mapBindleToAlchemy(
		declaration,
		{ [product.primitive]: mapping },
		{
			assessRequirements: () => ({ status: "supported" }),
		},
	);
	const resource = prebuiltResource<Services>({
		name,
		owner,
		mapped: Effect.provideService(mapped, PrebuiltApplication, release.app),
		physicalIdAttribute: product.physicalIdAttribute ?? "physicalId",
		providers: yard.providers(),
		resourceTypes: mapping.resourceTypes,
		state,
		signal: release.signal,
	});
	return {
		apply: resource.apply,
		async observe() {
			const result = await resource.observe();
			if (!result) return undefined;
			return readLive(
				result.resources,
				result.saved,
				product,
				mapping.resourceTypes,
				release,
			);
		},
	};
}

export function alchemyYardDeliveries<Services extends PrebuiltProviders>({
	yard,
	state,
	products: configured = [],
}: {
	yard: ConfiguredYard<Services>;
	state: PrebuiltState;
	products?: readonly AlchemyYardProduct[];
}): YardDelivery[] {
	if (!isProviderYard(yard))
		throw new Error("Alchemy delivery requires an executable Yard.");
	const products = z.array(alchemyYardProduct).parse(configured);
	for (const product of products) {
		const binding = yard.bindings.find(
			(row) => row.productId === product.productId,
		);
		if (!binding) throw new Error("No compatible Alchemy product binding.");
		for (const key of [
			"kind",
			"primitive",
			"port",
			"physicalIdAttribute",
		] as const) {
			if (
				Object.hasOwn(binding.properties, key) &&
				binding.properties[key] !== product[key]
			)
				throw new Error(
					"Alchemy configuration conflicts with its registered binding.",
				);
		}
	}
	const deliveries: YardDelivery[] = [];
	for (const row of yard.bindings) {
		const { productId, properties } = row;
		if (!productId) continue;
		const override = products.find(
			(candidate) => candidate.productId === productId,
		);
		const binding = discovery.safeParse(override ?? properties);
		if (
			!binding.success ||
			!Object.hasOwn(yard.mappings, binding.data.primitive)
		)
			continue;
		const product = { ...override, productId, ...binding.data };
		const mapping = yard.mappings[product.primitive];
		if (!mapping || !prebuiltAlchemyMapping(mapping, product)) continue;
		const projectionDigest = () =>
			sha256Digest(
				Buffer.from(
					canonicalJson(
						cloneAsJson({ product, resourceTypes: mapping.resourceTypes }),
					),
				),
			);
		deliveries.push({
			mode: "prebuilt",
			bindingKey: yardBindingRowKey(row),
			projectionDigest,
			yard,
			productId,
			kinds: Object.freeze([product.kind]),
			prepare(release) {
				if (
					release.projectionDigest !== undefined &&
					release.projectionDigest !== projectionDigest()
				)
					throw new Error(
						"Alchemy release does not match the registered Yard projection.",
					);
				return operation(release, product, yard, mapping, state);
			},
		});
	}
	if (new Set(deliveries.map((d) => d.productId)).size !== deliveries.length)
		throw new Error("Ambiguous prebuilt product in the Alchemy Yard.");
	const ids = products.map((p) => p.productId);
	if (
		new Set(ids).size !== ids.length ||
		ids.some((id) => !deliveries.some((delivery) => delivery.productId === id))
	)
		throw new Error(
			"Alchemy products must identify unique, compatible prebuilt bindings.",
		);

	return deliveries;
}
