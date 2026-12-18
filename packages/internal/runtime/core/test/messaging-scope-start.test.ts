import {
	DURABLE_MESSAGING_LIMITS,
	DURABLE_MESSAGING_WIT_INTERFACE,
	DURABLE_QUEUE_MAX_LIMITS,
	DURABLE_QUEUE_WIT_INTERFACE,
	type DurableMessaging,
	type DurableQueue,
} from "@hobo/core";
import { expect, it, vi } from "vitest";
import { aliasAsyncComponentHost } from "../src/bindle-async-component.js";
import { instantiateBindleQueueAsync } from "../src/bindle-queue-component.js";
import { createBindleQueueWitHost } from "../src/bindle-queue-host.js";
import {
	createBindleTopicWitHost,
	createDurableMessagingLifecycle,
	createDurableMessagingLimitsGrant,
	instantiateDurableMessagingAsync,
} from "../src/durable-messaging-host.js";

const unused = async (): Promise<never> => {
	throw new Error("unexpected provider call");
};
const queue: DurableQueue = {
	limits: unused,
	enqueue: unused,
	dequeue: unused,
	complete: unused,
	release: unused,
	extendLease: unused,
};
const topics: DurableMessaging = {
	limits: DURABLE_MESSAGING_LIMITS,
	ensureTopic: unused,
	ensureSubscription: unused,
	publish: unused,
	consume: unused,
	ack: unused,
	nack: unused,
	compact: unused,
	events: unused,
};
const queueGraph = {
	bindleName: "shop",
	applicationName: "web",
	resources: {
		web: { kind: "web", name: "web", declaredAllow: [], dependsOn: ["queue"] },
		jobs: {
			kind: "queue",
			name: "jobs",
			declaredAllow: ["enqueue"],
			dependsOn: [],
		},
	},
	edges: [{ from: "web", to: "jobs" }],
};
const topicGraph = {
	bindleName: "shop",
	applicationName: "web",
	resources: {
		web: { kind: "web", name: "web", declaredAllow: [], dependsOn: ["topic"] },
		orders: {
			kind: "topic",
			name: "orders",
			declaredAllow: ["publish"],
			dependsOn: [],
		},
	},
	edges: [{ from: "web", to: "orders" }],
	bindings: [{ resourceName: "orders", topic: "orders", subscriptions: [] }],
};
const digest = `sha256:${"a".repeat(64)}`;

it("does not start a component against a revoked queue scope", async () => {
	vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
	try {
		const scope = createBindleQueueWitHost(
			queueGraph,
			[
				{
					resourceName: "jobs",
					port: queue,
					limits: DURABLE_QUEUE_MAX_LIMITS,
					maxInFlight: 1,
					timeoutMs: 1000,
				},
			],
			{ now: () => 1000, verify: () => true },
		);
		const host = scope.queue("jobs");
		const alias = Object.freeze({ ...host });
		aliasAsyncComponentHost(host, alias);
		scope.revoke();
		const instantiate = vi.fn(() => "ready");
		expect(
			await instantiateBindleQueueAsync(host, {
				component: {
					digest,
					imports: [DURABLE_QUEUE_WIT_INTERFACE],
					instantiate,
				},
				verify: () => true,
			}),
		).toEqual({ status: "unknown" });
		expect(instantiate).not.toHaveBeenCalled();
		expect(
			await instantiateBindleQueueAsync(alias, {
				component: {
					digest,
					imports: [DURABLE_QUEUE_WIT_INTERFACE],
					instantiate,
				},
				verify: () => true,
			}),
		).toEqual({ status: "unknown" });
		expect(instantiate).not.toHaveBeenCalled();
	} finally {
		vi.unstubAllGlobals();
	}
});

it("fences a queue component revoked before its factory can run", async () => {
	vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
	try {
		const scope = createBindleQueueWitHost(
			queueGraph,
			[
				{
					resourceName: "jobs",
					port: queue,
					limits: DURABLE_QUEUE_MAX_LIMITS,
					maxInFlight: 1,
					timeoutMs: 1000,
				},
			],
			{ now: () => 1000, verify: () => true },
		);
		const instantiate = vi.fn(() => "ready");
		const pending = instantiateBindleQueueAsync(scope.queue("jobs"), {
			component: {
				digest,
				imports: [DURABLE_QUEUE_WIT_INTERFACE],
				instantiate,
			},
			verify: () => true,
		});
		scope.revoke();
		expect(await pending).toEqual({ status: "unknown" });
		expect(instantiate).not.toHaveBeenCalled();
	} finally {
		vi.unstubAllGlobals();
	}
});

it("does not disclose a component if its queue scope is revoked during startup", async () => {
	vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
	let release = () => {};
	let signal = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const started = new Promise<void>((resolve) => {
		signal = resolve;
	});
	try {
		const scope = createBindleQueueWitHost(
			queueGraph,
			[
				{
					resourceName: "jobs",
					port: queue,
					limits: DURABLE_QUEUE_MAX_LIMITS,
					maxInFlight: 1,
					timeoutMs: 1000,
				},
			],
			{ now: () => 1000, verify: () => true },
		);
		const pending = instantiateBindleQueueAsync(scope.queue("jobs"), {
			component: {
				digest,
				imports: [DURABLE_QUEUE_WIT_INTERFACE],
				instantiate: async () => {
					signal();
					await gate;
					return "ready";
				},
			},
			verify: () => true,
		});
		await started;
		scope.revoke();
		release();
		expect(await pending).toEqual({ status: "unknown" });
	} finally {
		release();
		vi.unstubAllGlobals();
	}
});

it("fences only the revoked topic scope when lifecycle capacity is shared", async () => {
	vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
	try {
		const lifecycle = createDurableMessagingLifecycle();
		const options = {
			lifecycle,
			limitsGrant: createDurableMessagingLimitsGrant(),
			verify: () => true,
		};
		const revoked = createBindleTopicWitHost(topics, topicGraph, options);
		const other = createBindleTopicWitHost(topics, topicGraph, options);
		const pendingLimits = revoked.host.limits();
		revoked.revoke();
		expect(await pendingLimits).toEqual({ tag: "unavailable" });
		expect(await revoked.host.limits()).toEqual({ tag: "unavailable" });
		expect(await other.host.limits()).toMatchObject({ tag: "available" });
		const instantiate = vi.fn(() => "ready");
		const component = {
			digest,
			imports: [DURABLE_MESSAGING_WIT_INTERFACE],
			instantiate,
		};
		expect(
			await instantiateDurableMessagingAsync(revoked.host, {
				component,
				verify: () => true,
			}),
		).toEqual({ status: "unknown" });
		expect(instantiate).not.toHaveBeenCalled();
		expect(
			await instantiateDurableMessagingAsync(other.host, {
				component,
				verify: () => true,
			}),
		).toEqual({ status: "started", value: "ready" });
	} finally {
		vi.unstubAllGlobals();
	}
});
