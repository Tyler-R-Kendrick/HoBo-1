import {
	type ProviderYard,
	registerProviderYard,
	type YardCatalog,
	type YardPrimitiveMappings,
	type YardProviderLayer,
} from "@hobo/yards/provider-contract";
import type { ResourceLike } from "alchemy/Resource";
import type { ProviderServices } from "alchemy/Stack";
import type * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";

type ResourceMappings = YardPrimitiveMappings<ResourceLike>;
export type AlchemyProviderYard = ProviderYard<ResourceMappings>;
type RequiredProviders<M extends ResourceMappings> = Extract<
	Effect.Services<ReturnType<NonNullable<M[keyof M]>["build"]>>,
	ProviderServices
>;

interface YardImplementation<
	M extends ResourceMappings,
	L extends YardProviderLayer,
> {
	readonly mappings: M;
	readonly providers: () => L &
		Layer.Layer<RequiredProviders<NoInfer<M>>, unknown, unknown>;
}
interface YardOptions<M extends ResourceMappings, L extends YardProviderLayer>
	extends YardImplementation<M, L> {
	readonly name: string;
	readonly properties?: YardCatalog["properties"] | undefined;
}

export function configureYard<
	const M extends ResourceMappings,
	L extends YardProviderLayer,
>(options: YardOptions<M, L>): ProviderYard<M, L>;
export function configureYard<
	const M extends ResourceMappings,
	L extends YardProviderLayer,
>(
	catalog: YardCatalog,
	implementation: YardImplementation<M, L>,
): ProviderYard<M, L>;
export function configureYard<
	const M extends ResourceMappings,
	L extends YardProviderLayer,
>(
	...input: [YardOptions<M, L>] | [YardCatalog, YardImplementation<M, L>]
): ProviderYard<M, L> {
	return input.length === 1
		? registerProviderYard(input[0])
		: registerProviderYard(input[0], input[1]);
}
