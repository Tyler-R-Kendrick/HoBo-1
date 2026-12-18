import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { instantiateBindleMessagingStorageAsync } from "@hobo/runtime-core/bindle-storage-component";
import { startPool } from "./rivet-composed-main.mjs";

await startPool(async ({ kv, buckets, queues, topics }) => {
	const directory = fileURLToPath(new URL("./compiled/", import.meta.url));
	const componentBytes = await readFile(join(directory, "component.wasm"));
	const digest = `sha256:${createHash("sha256").update(componentBytes).digest("hex")}`;
	if (digest !== process.env.HOBO_TEST_COMPONENT_DIGEST)
		throw new Error("component digest mismatch");
	const { instantiate } = await import("./compiled/probe.js");
	const kvHost = kv.wit("settings");
	const bucketHost = buckets.wit("assets");
	const queueHost = queues.queue("jobs");
	const topicHost = topics.host;
	const factory = (imports) =>
		instantiate(
			async (name) =>
				WebAssembly.compile(await readFile(join(directory, name))),
			imports,
		);
	const component = {
		digest,
		imports: [
			"hobo:keyvalue/store@0.1.0",
			"hobo:blobstore/store@0.1.0",
			"hobo:queue/queue@0.1.0",
			"hobo:durable-messaging/messaging@0.1.0",
		],
		instantiate: factory,
	};
	const started = await instantiateBindleMessagingStorageAsync(
		kvHost,
		bucketHost,
		queueHost,
		topicHost,
		{
			component,
			verify: (candidate, hosts) =>
				candidate.digest === digest &&
				candidate.instantiate === factory &&
				hosts.kv === kvHost &&
				hosts.bucket === bucketHost &&
				hosts.queue === queueHost &&
				hosts.topics === topicHost,
		},
	);
	if (started.status !== "started")
		throw new Error(`component startup: ${started.status}`);
	return started.value.run();
});
