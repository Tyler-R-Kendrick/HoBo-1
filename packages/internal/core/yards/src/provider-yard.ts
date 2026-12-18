import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
	yard as createCatalog,
	isYard as isYardCatalog,
	type Yard as YardCatalog,
	type YardConfig,
} from "./yard.js";

const providerYardBrand: unique symbol = Symbol.for("hobo.provider-yard/v1");

export type YardProviderLayer = Layer.Layer<never, unknown, unknown>;

export type MappedPrimitive<Resource extends object = object> =
	| {
			readonly primary: Resource;
			readonly resources: readonly Resource[];
			readonly boundDependencies: readonly string[];
	  }
	| {
			readonly primary?: never;
			readonly resources: readonly [];
			readonly binding: object;
			readonly boundDependencies: readonly string[];
	  };

export interface PrimitiveImplementation<Resource extends object = object> {
	readonly build: (
		...input: never[]
	) => Effect.Effect<MappedPrimitive<Resource>, never, unknown>;
}

export type YardPrimitiveMappings<Resource extends object = object> = Readonly<
	Record<string, PrimitiveImplementation<Resource> | undefined>
>;

interface YardImplementation<
	M extends YardPrimitiveMappings,
	L extends YardProviderLayer,
> {
	readonly mappings: M;
	readonly providers: () => L;
}

interface CustomYardOptions<
	M extends YardPrimitiveMappings,
	L extends YardProviderLayer,
> extends YardImplementation<M, L> {
	readonly name: string;
	readonly properties?: YardConfig["properties"];
}

export interface ProviderYard<
	M extends YardPrimitiveMappings = YardPrimitiveMappings,
	L extends YardProviderLayer = YardProviderLayer,
> extends YardCatalog,
		YardImplementation<M, L> {
	readonly [providerYardBrand]: true;
}

export function registerProviderYard<
	const M extends YardPrimitiveMappings,
	L extends YardProviderLayer,
>(options: CustomYardOptions<M, L>): ProviderYard<M, L>;
export function registerProviderYard<
	const M extends YardPrimitiveMappings,
	L extends YardProviderLayer,
>(
	catalog: YardCatalog,
	implementation: YardImplementation<M, L>,
): ProviderYard<M, L>;
export function registerProviderYard<
	const M extends YardPrimitiveMappings,
	L extends YardProviderLayer,
>(
	...args: [CustomYardOptions<M, L>] | [YardCatalog, YardImplementation<M, L>]
): ProviderYard<M, L> {
	const catalog =
		args.length === 2
			? args[0]
			: createCatalog(args[0].name, {
					provider: args[0].name,
					properties: args[0].properties ?? {},
				});
	const { mappings, providers } = args.length === 2 ? args[1] : args[0];
	if (!isYardCatalog(catalog))
		throw new TypeError(
			"registerProviderYard requires a parsed provider catalog.",
		);
	if (!(providers instanceof Function))
		throw new TypeError("A Yard needs its provider layer factory.");
	const operations = mappings && Object.values(mappings);
	if (
		!operations?.length ||
		!operations.every((entry) => entry?.build instanceof Function)
	) {
		throw new TypeError(
			"A Yard needs an executable implementation for every configured primitive.",
		);
	}
	const configured = Object.create(
		Object.getPrototypeOf(catalog),
		Object.getOwnPropertyDescriptors(catalog),
	);
	Object.defineProperties(configured, {
		[providerYardBrand]: { value: true },
		mappings: { value: Object.freeze(mappings) },
		providers: {
			value: () => {
				const layer = providers();
				if (!Layer.isLayer(layer))
					throw new TypeError(
						"The Yard provider factory must return an Effect Layer.",
					);
				return layer;
			},
		},
	});
	return Object.freeze(configured);
}

export function isProviderYard<T>(value: T): value is T & ProviderYard {
	return (
		isYardCatalog(value) &&
		Object.getOwnPropertyDescriptor(value, providerYardBrand)?.value === true
	);
}
