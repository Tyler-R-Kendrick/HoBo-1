import type { Providers } from "@alchemy.run/rivet";
import type { AlchemyPrimitiveMapper } from "@hobo/iac-alchemy/bindle-contract";
import {
	inspectRivetBindleKvApplication,
	type RivetBindleKvApplication,
} from "./rivet-bindle-kv.js";
import { createStorageMappers } from "./rivet-bindle-storage-mapper.js";
import type { RivetHttpKvMapperOptions } from "./rivet-http-kv.js";
import type { RivetHttpEntrypoint } from "./rivet-runtime.js";

export interface RivetBindleKvMapperOptions
	extends Omit<RivetHttpKvMapperOptions, "application"> {
	readonly application: RivetBindleKvApplication;
}
export function createRivetBindleKvMappers<Requirements>(
	options: RivetBindleKvMapperOptions,
): Readonly<
	Record<
		"api" | "web" | "service" | "ui" | "kv",
		AlchemyPrimitiveMapper<RivetHttpEntrypoint, Requirements, Providers>
	>
> {
	const { storage, ...apps } = createStorageMappers<
		Requirements,
		RivetBindleKvApplication
	>(
		options,
		"kv",
		inspectRivetBindleKvApplication,
		[
			"Only the captured application and its one asynchronous key-value dependency share this verified pool.",
			"The synchronous WASI key-value store is not implemented.",
		],
		[
			"The asynchronous key-value actor shares the application's verified pool; host fencing, storage bounds and pricing coverage are required.",
			"The synchronous WASI key-value store is not implemented; reconcile unknown mutations before retrying.",
		],
	);
	return Object.freeze({ ...apps, kv: storage });
}
