import { types } from "node:util";
import {
	type AtomicTopicPortOptions,
	createAtomicTopicBusPort,
	createAtomicTopicPort,
	inspectAtomicTopicBusPort,
} from "@hobo/runtime-core/atomic-topic-port";
import {
	type BindleTopicHostClaim,
	createBindleTopicWitHost,
} from "@hobo/runtime-core/durable-messaging-host";
import {
	type CloudflareD1QueueDatabase,
	createCloudflareD1QueueStore,
} from "./cloudflare-d1-queue.js";
import type { CloudflareWorkerTopicHost } from "./cloudflare-runtime.js";

export function createCloudflareD1TopicBusPort(
	options: Omit<AtomicTopicPortOptions, "store"> & {
		readonly database: CloudflareD1QueueDatabase;
		readonly busKey: string;
	},
) {
	const { database, busKey, ...config } = options;
	const store = createCloudflareD1QueueStore({ database, queueKey: busKey });
	return Object.freeze({
		store,
		port: createAtomicTopicPort({ ...config, store }),
	});
}

export interface CloudflareD1TopicClaim extends BindleTopicHostClaim {
	readonly database: CloudflareD1QueueDatabase;
	readonly busKey: string;
}

export function createCloudflareD1TopicWorkerHost(options: {
	readonly bus: Omit<
		Parameters<typeof createCloudflareD1TopicBusPort>[0],
		"database" | "busKey" | "topic" | "additionalTopics"
	>;
	readonly busKey: (input: {
		readonly bindleName: string;
		readonly topics: readonly string[];
	}) => string;
	readonly subscriptions: (
		resourceName: string,
	) => Parameters<
		typeof createBindleTopicWitHost
	>[1]["bindings"][number]["subscriptions"];
	readonly host: Omit<
		Parameters<typeof createCloudflareD1TopicBusScope>[0]["host"],
		"portMetadataGrant"
	>;
}): CloudflareWorkerTopicHost {
	const groups = new Map<
		string,
		{
			readonly database: CloudflareD1QueueDatabase;
			readonly allow: string;
			readonly busKey: string;
		}
	>();
	const bus = Object.freeze({
		...options.bus,
		scope: Object.freeze({ ...options.bus.scope }),
	});
	const host = Object.freeze({ ...options.host });
	const busKeyFor = options.busKey;
	const subscriptions = options.subscriptions;
	const worker: CloudflareWorkerTopicHost = {
		createTopicScope(input) {
			const { bindleName, applicationName, bindings, database } = input;
			const topics = bindings.map((binding) => binding.name);
			const first = topics[0];
			if (first === undefined) throw new Error("cloudflare_d1_topic.empty_bus");
			const key = JSON.stringify([bindleName, applicationName, topics]);
			const allow = JSON.stringify(bindings);
			const busKey = busKeyFor({ bindleName, topics });
			const previous = groups.get(key);
			if (
				previous &&
				(previous.database !== database ||
					previous.allow !== allow ||
					previous.busKey !== busKey)
			)
				throw new Error("cloudflare_d1_topic.binding_changed");
			if (!previous && groups.size >= 128)
				throw new Error("cloudflare_d1_topic.host_capacity");
			const resources: Record<
				string,
				{
					name: string;
					kind: string;
					declaredAllow: readonly string[];
					dependsOn: readonly string[];
				}
			> = Object.create(null);
			resources[applicationName] = {
				name: applicationName,
				kind: "application",
				declaredAllow: [],
				dependsOn: topics.map(() => "topic"),
			};
			for (const binding of bindings)
				resources[binding.name] = {
					name: binding.name,
					kind: "topic",
					declaredAllow: binding.allow,
					dependsOn: [],
				};
			const scope = createCloudflareD1TopicBusScope({
				bus: {
					...bus,
					database,
					busKey,
					topic: first,
					additionalTopics: topics.slice(1),
				},
				graph: {
					bindleName,
					applicationName,
					resources,
					edges: topics.map((name) => ({ from: applicationName, to: name })),
					bindings: topics.map((name) => ({
						resourceName: name,
						topic: name,
						subscriptions: subscriptions(name),
					})),
				},
				host: {
					...host,
					verify: async (claim) => {
						if (!input.current()) return false;
						return (await host.verify(claim)) === true && input.current();
					},
				},
			});
			if (!previous) groups.set(key, { database, allow, busKey });
			return scope;
		},
	};
	return Object.freeze(worker);
}

export function createCloudflareD1TopicBusScope(options: {
	readonly bus: Parameters<typeof createCloudflareD1TopicBusPort>[0];
	readonly graph: Parameters<typeof createBindleTopicWitHost>[1];
	readonly host: Omit<
		Parameters<typeof createBindleTopicWitHost>[2],
		"verify" | "portMetadataGrant"
	> & {
		readonly verify: (
			claim: CloudflareD1TopicClaim,
		) => boolean | Promise<boolean>;
	};
}) {
	const { database, busKey, ...bus } = options.bus;
	const { verify, ...host } = options.host;
	/* oxlint-disable-next-line anti-slop/no-runtime-typeof */
	if (typeof verify !== "function" || types.isProxy(verify))
		throw new TypeError("cloudflare_d1_topic.invalid_verifier");
	const store = createCloudflareD1QueueStore({ database, queueKey: busKey });
	const port = createAtomicTopicBusPort({
		...bus,
		store,
	});
	const identity = inspectAtomicTopicBusPort(port);
	if (identity === undefined)
		throw new TypeError("cloudflare_d1_topic.invalid_bus");
	const scope = createBindleTopicWitHost(port, options.graph, {
		...host,
		verify: (claim) => verify(Object.freeze({ ...claim, database, busKey })),
	});
	for (let index = 0; index < scope.bindings.length; index++) {
		const binding = scope.bindings[index];
		let declared = false;
		for (let position = 0; position < identity.topics.length; position++) {
			if (identity.topics[position] === binding?.grant.topic) declared = true;
		}
		if (!declared) {
			scope.revoke();
			throw new TypeError("cloudflare_d1_topic.scope_topic_mismatch");
		}
		for (const subscription of binding?.grant.subscriptions ?? []) {
			let destinationDeclared = false;
			for (let position = 0; position < identity.topics.length; position++) {
				if (identity.topics[position] === subscription.deadLetterTopic)
					destinationDeclared = true;
			}
			if (!destinationDeclared) {
				scope.revoke();
				throw new TypeError("cloudflare_d1_topic.scope_topic_mismatch");
			}
		}
	}
	return scope;
}
