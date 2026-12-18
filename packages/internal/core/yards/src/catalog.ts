import { type Yard, type YardConfig, yard } from "./yard.js";

export interface CatalogRow {
	readonly profile: string;
	readonly productId?: string;
	readonly connectivityId?: string;
	readonly properties?: NonNullable<YardConfig["properties"]>;
}

export interface YardSpecLike {
	readonly provider: string;
	readonly regions: readonly string[];
	readonly bindings: readonly CatalogRow[];
}

export interface ComposedYardOptions
	extends Omit<YardConfig, "provider" | "bindings"> {
	readonly name?: string;
}

export function regionOption(regions: readonly string[] | undefined): {
	readonly regions?: readonly string[];
} {
	return regions === undefined ? {} : { regions };
}

export function composeYard(
	defaultName: string,
	spec: YardSpecLike,
	options: ComposedYardOptions = {},
): Yard {
	const { name, regions, ...rest } = options;
	return yard(name ?? defaultName, {
		...rest,
		provider: spec.provider,
		regions: regions ?? spec.regions,
		bindings: spec.bindings,
	});
}
