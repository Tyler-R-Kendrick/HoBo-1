import { isJsonString } from "@hobo/core/json";
import type { PrebuiltState } from "@hobo/iac-alchemy/prebuilt";
import { yardBindingRowKey } from "@hobo/manifest-bindings";
import {
	isProviderYard,
	type ProviderYard,
	type StationManifest,
} from "@hobo/yards";
import { isLayer } from "effect/Layer";
import { z } from "zod";
import {
	type AlchemyYardProduct,
	alchemyYardDeliveries,
	alchemyYardProduct,
} from "./alchemy.js";
import { applicationKind } from "./application.js";
import { prebuiltCatalog, prebuiltNativeOptions } from "./catalog.js";
import type { YardDelivery } from "./contract.js";
import { type NativeYardOptions, nativeYardDeliveries } from "./native.js";

const nativeProvider = z
	.strictObject({
		credentialRef: z.custom<NativeYardOptions["credentialRef"]>(
			(value) => isJsonString(value) && value.startsWith("owner://"),
		),
		options: prebuiltNativeOptions.optional(),
		catalog: z
			.custom<typeof prebuiltCatalog>((value) => value instanceof Function)
			.optional(),
		registry: z
			.custom<NativeYardOptions["registry"]>(
				(value) => value instanceof Function,
			)
			.optional(),
		prebuilt: z
			.custom<NonNullable<NativeYardOptions["prebuilt"]>>(
				(value) => value instanceof Function,
			)
			.optional(),
	})
	.refine((entry) => !(entry.registry && (entry.options || entry.catalog)));
type NativeProvider = z.infer<typeof nativeProvider>;

type AlchemyOptions = Parameters<typeof alchemyYardDeliveries>[0];
const alchemyProvider: z.ZodType<{
	state: PrebuiltState;
	products?: readonly AlchemyYardProduct[] | undefined;
}> = z.strictObject({
	state: z.custom<AlchemyOptions["state"]>(isLayer),
	products: z.array(alchemyYardProduct).readonly().optional(),
});

export const yardProviderDiscovery = z
	.array(
		z
			.strictObject({
				yard: z.custom<ProviderYard>(isProviderYard),
				native: nativeProvider.optional(),
				alchemy: alchemyProvider.optional(),
			})
			.refine((entry) => entry.native || entry.alchemy),
	)
	.min(1)
	.readonly();

export type YardProviderDiscovery = z.infer<typeof yardProviderDiscovery>;

const mapper = z.object({
	build: z.custom((value) => value instanceof Function),
	bindsEntrypoint: z.boolean(),
	annotations: z.array(z.string()),
	operations: z.array(z.string()),
	resourceTypes: z.array(z.string()),
});

const alchemyYard = z.custom<AlchemyOptions["yard"]>(
	(yard) =>
		isProviderYard(yard) &&
		Object.values(yard.mappings).every(
			(item) => mapper.safeParse(item).success,
		),
);

function nativeDeliveries(yard: ProviderYard, native: NativeProvider) {
	const registry =
		native.registry ??
		(native.catalog ?? prebuiltCatalog)(yard, native.options);
	const options = { registry, credentialRef: native.credentialRef };
	return nativeYardDeliveries(
		yard,
		native.prebuilt ? { ...options, prebuilt: native.prebuilt } : options,
	);
}

const registration = z.object({
	providers: yardProviderDiscovery.optional(),
	deliveries: z
		.array(
			z
				.object({
					mode: z.literal("prebuilt"),
					bindingKey: z.string().min(1).optional(),
					projectionDigest: z
						.custom<NonNullable<YardDelivery["projectionDigest"]>>(
							(value) => value instanceof Function,
						)
						.optional(),
					yard: z.custom<ProviderYard>(isProviderYard),
					productId: z.string().min(1),
					kinds: z.array(applicationKind).min(1).readonly(),
					prepare: z.custom<YardDelivery["prepare"]>(
						(value) => value instanceof Function,
					),
				})
				.readonly(),
		)
		.readonly()
		.optional(),
});

export type YardDeliveryRegistration = z.infer<typeof registration>;

export function discoverYardDeliveries(
	station: StationManifest,
	providers: YardProviderDiscovery,
): readonly YardDelivery[] {
	return parseYardDeliveries(station, { providers });
}

export function parseYardDeliveries<T>(
	station: StationManifest,
	input: T,
): readonly YardDelivery[] {
	const { providers: entries = [], deliveries: explicit = [] } =
		registration.parse(input);
	const seen = new Set<ProviderYard>();
	for (const { yard } of entries) {
		if (!station.yards.includes(yard) || seen.has(yard))
			throw new Error(
				"Discovery requires unique Yards registered at this Station.",
			);
		seen.add(yard);
	}
	const deliveries: YardDelivery[] = [];
	const registered = new Map<ProviderYard, Set<string>>();
	function register(delivery: YardDelivery) {
		const { yard, productId, bindingKey } = delivery;
		const ids = registered.get(yard) ?? new Set<string>();
		if (
			!station.yards.includes(yard) ||
			ids.has(productId) ||
			yard.bindings.filter(
				(binding) =>
					binding.productId === productId &&
					(bindingKey === undefined ||
						bindingKey === yardBindingRowKey(binding)),
			).length !== 1
		)
			throw new TypeError("Unreachable or ambiguous Yard delivery");
		ids.add(productId);
		registered.set(yard, ids);
		deliveries.push(Object.freeze(delivery));
	}
	for (const delivery of explicit) register(delivery);
	for (const { yard, native, alchemy } of entries) {
		const matches: YardDelivery[] = [];
		if (native) matches.push(...nativeDeliveries(yard, native));
		if (alchemy)
			matches.push(
				...alchemyYardDeliveries({
					yard: alchemyYard.parse(yard),
					state: alchemy.state,
					products: alchemy.products ?? [],
				}),
			);
		if (!matches.length)
			throw new Error(
				"The Yard needs an unambiguous, readable prebuilt provider.",
			);
		for (const match of matches) register(match);
	}
	if (!deliveries.length)
		throw new TypeError(
			"A Station needs at least one compatible prebuilt delivery.",
		);
	return Object.freeze(deliveries);
}
