import { providers } from "@alchemy.run/cloudflare/Providers";
import {
	type CloudflareYardOptions as CloudflareCatalogOptions,
	cloudflareYardSpec,
} from "@hobo/cloud-cloudflare";
import { configureYard } from "@hobo/iac-alchemy/yard";
import type { ProviderYard } from "@hobo/stations/yard";
import type { Yard as ParsedYard } from "@hobo/yards/catalog";
import {
	type ComposedYardOptions,
	composeYard,
	regionOption,
} from "@hobo/yards/catalog";
import { cloudflareBindleMappers } from "./cloudflare.js";

export {
	type CronTriggersOptions,
	cronTriggers,
	type D1Options,
	d1,
	type KvOptions,
	kv,
	type PagesOptions,
	pages,
	type QueuesOptions,
	queues,
	R2_JURISDICTIONS,
	type R2Jurisdiction,
	type R2Options,
	r2,
	type WorkersOptions,
	workers,
} from "@hobo/cloud-cloudflare";

export const PROVIDER_ID = "cloudflare";

export const DEFAULT_CLOUDFLARE_YARD_NAME = "cloudflare";

export interface CloudflareYardOptions
	extends ComposedYardOptions,
		Omit<CloudflareCatalogOptions, "name"> {}

function parseCatalog(options: CloudflareYardOptions = {}): ParsedYard {
	return composeYard(
		DEFAULT_CLOUDFLARE_YARD_NAME,
		cloudflareYardSpec(regionOption(options.regions)),
		options,
	);
}

export function Yard<Requirements>(
	options: CloudflareYardOptions & {
		readonly primitives: Parameters<
			typeof cloudflareBindleMappers<Requirements>
		>[0];
	},
): ProviderYard<
	ReturnType<typeof cloudflareBindleMappers<Requirements>>,
	ReturnType<typeof providers>
> {
	const { primitives, ...catalog } = options;
	return configureYard(parseCatalog(catalog), {
		mappings: cloudflareBindleMappers<Requirements>(primitives),
		providers,
	});
}

export { parseCatalog as Catalog };
