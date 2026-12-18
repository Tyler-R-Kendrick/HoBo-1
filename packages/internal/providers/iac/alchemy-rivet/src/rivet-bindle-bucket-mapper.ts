import type { Providers } from "@alchemy.run/rivet";
import type { AlchemyPrimitiveMapper } from "@hobo/iac-alchemy/bindle-contract";
import {
	inspectRivetBindleBucketApplication,
	type RivetBindleBucketApplication,
} from "./rivet-bindle-bucket.js";
import { createStorageMappers } from "./rivet-bindle-storage-mapper.js";
import type { RivetHttpKvMapperOptions } from "./rivet-http-kv.js";
import type { RivetHttpEntrypoint } from "./rivet-runtime.js";

export interface RivetBindleBucketMapperOptions
	extends Omit<RivetHttpKvMapperOptions, "application"> {
	readonly application: RivetBindleBucketApplication;
}
export function createRivetBindleBucketMappers<Requirements>(
	options: RivetBindleBucketMapperOptions,
): Readonly<
	Record<
		"api" | "web" | "service" | "ui" | "bucket",
		AlchemyPrimitiveMapper<RivetHttpEntrypoint, Requirements, Providers>
	>
> {
	const { storage, ...apps } = createStorageMappers<
		Requirements,
		RivetBindleBucketApplication
	>(
		options,
		"bucket",
		inspectRivetBindleBucketApplication,
		[
			"Only the captured application and its one asynchronous bucket dependency share this verified pool.",
			"Blob events, presigned URLs, streaming and the synchronous WASI blobstore are not implemented.",
		],
		[
			"Bucket objects share the application's verified DurableObject pool; host namespace isolation, storage bounds and pricing coverage are required.",
			"Object bodies are limited to 20,480 bytes; names and content types are limited to 512 bytes.",
			"Blob events, presigned URLs, streaming and the synchronous WASI blobstore are not implemented; reconcile unknown mutations before retrying.",
		],
	);
	return Object.freeze({ ...apps, bucket: storage });
}
