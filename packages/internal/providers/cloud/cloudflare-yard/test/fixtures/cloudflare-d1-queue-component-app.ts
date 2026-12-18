import {
	DURABLE_QUEUE_MAX_LIMITS,
	DURABLE_QUEUE_WIT_INTERFACE,
} from "@hobo/core";
import {
	type BindleQueueAsyncImports,
	instantiateBindleQueueAsync,
} from "@hobo/runtime-core/bindle-queue-component";
import { createCloudflareD1QueueWorkerHost } from "../../src/cloudflare-d1-queue.js";
import {
	bindleCloudflareWorker,
	type CloudflareBindleEntrypoint,
	cloudflareBindings,
} from "../../src/cloudflare-runtime.js";

type Instantiate = (
	load: (name: string) => WebAssembly.Module,
	imports: BindleQueueAsyncImports,
) => Promise<{ run(): Promise<string> }>;
let dependencies:
	| {
			instantiate: Instantiate;
			modules: Readonly<Record<string, WebAssembly.Module>>;
			digest: string;
	  }
	| undefined;
const entrypoint: CloudflareBindleEntrypoint = (context) => async () => {
	if (!dependencies) throw new Error("component dependencies missing");
	const { instantiate, modules, digest } = dependencies;
	const queue = cloudflareBindings(context).queue("jobs");
	const factory = (imports: BindleQueueAsyncImports) =>
		instantiate((name) => {
			const module = modules[name];
			if (!module) throw new Error(`missing core module: ${name}`);
			return module;
		}, imports);
	const component = {
		digest,
		imports: [DURABLE_QUEUE_WIT_INTERFACE],
		instantiate: factory,
	};
	const started = await instantiateBindleQueueAsync(queue, {
		component,
		verify: (candidate, host) =>
			candidate.digest === digest &&
			candidate.instantiate === factory &&
			host === queue,
	});
	if (started.status !== "started")
		throw new Error(`component startup: ${started.status}`);
	return new Response(await started.value.run());
};
export const application = {
	name: "shop",
	resources: {
		jobs: {
			kind: "queue",
			name: "jobs",
			stableId: "queue:jobs",
			declaredAllow: ["enqueue"],
			dependsOn: [],
			annotations: [
				{
					provider: "cloudflare",
					option: "d1-durable-queue",
					config: { maxLogEvents: 512, maxLogBytes: 262_144 },
				},
			],
		},
		web: {
			kind: "web",
			name: "web",
			stableId: "web:web",
			declaredAllow: [],
			dependsOn: ["queue"],
			annotations: [
				{
					provider: "hobo",
					option: "session-replay",
					config: { enabled: false },
				},
			],
		},
	},
	edges: [{ from: "web", to: "jobs" }],
	requirements: {},
	entrypoint: (name: string) => (name === "web" ? entrypoint : undefined),
};
const worker = bindleCloudflareWorker(
	application,
	"web",
	createCloudflareD1QueueWorkerHost({
		queueKey: ({ resourceName }) => resourceName,
		limits: {
			...DURABLE_QUEUE_MAX_LIMITS,
			nameBytes: 32,
			payloadBytes: 64,
			attributeCount: 2,
			attributeBytes: 32,
			batchSize: 2,
			leaseMs: 100,
			operationWindowMs: 10_000,
			retainedMessages: 4,
			retainedReceipts: 20,
			deliveryAttempts: 2,
		},
		maxInFlight: 2,
		timeoutMs: 10_000,
		now: () => 1000,
		verify: () => true,
	}),
);
export default worker;
export function createProbe(
	instantiate: Instantiate,
	modules: Readonly<Record<string, WebAssembly.Module>>,
	digest: string,
) {
	dependencies = { instantiate, modules, digest };
	return worker;
}
