import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { DURABLE_QUEUE_MAX_LIMITS, type DurableQueue } from "@hobo/core";
import { describe, expect, it, vi } from "vitest";
import { createAtomicDurableQueue } from "../src/atomic-durable-queue.js";
import {
	type BindleQueueClaim,
	compileBindleQueueGrants,
	createBindleQueueWitHost,
	createBindleRemoteQueueWitHost,
} from "../src/bindle-queue-host.js";
import { createDurableQueueWitHost } from "../src/durable-queue-host.js";
import { createSqliteAtomicQueueStore } from "../src/sqlite-atomic-queue-store.js";

const limits = {
	...DURABLE_QUEUE_MAX_LIMITS,
	payloadBytes: 32,
	batchSize: 2,
	leaseMs: 100,
	operationWindowMs: 5000,
};
const graph = {
	bindleName: "shop",
	applicationName: "web",
	resources: {
		web: {
			kind: "web",
			name: "web",
			declaredAllow: [],
			dependsOn: ["queue", "queue", "topic"],
		},
		jobs: {
			kind: "queue",
			name: "jobs",
			declaredAllow: ["enqueue", "dequeue"],
			dependsOn: [],
		},
		audit: {
			kind: "queue",
			name: "audit",
			declaredAllow: ["enqueue"],
			dependsOn: [],
		},
		events: {
			kind: "topic",
			name: "events",
			declaredAllow: ["publish"],
			dependsOn: [],
		},
	},
	edges: [
		{ from: "web", to: "jobs" },
		{ from: "web", to: "audit" },
		{ from: "web", to: "events" },
	],
};
const operation = (nonce: string) => ({
	id: `v1.2000.${nonce}`,
	expiresAtMs: 2000n,
});
const request = (nonce: string) => ({
	operation: operation(nonce),
	message: {
		idempotencyKey: "job",
		body: new Uint8Array([0, 255, 7]),
		attributes: [],
	},
});

function sqliteQueues() {
	const sqlite = new DatabaseSync(":memory:");
	const database = {
		async execute(query: string, ...args: unknown[]) {
			return sqlite.prepare(query).all(...(args as SQLInputValue[]));
		},
	};
	const port = (queueKey: string) =>
		createAtomicDurableQueue({
			store: createSqliteAtomicQueueStore({ database, queueKey }),
			limits,
			now: () => 1000,
		});
	return { sqlite, jobs: port("jobs"), audit: port("audit") };
}
function bindings<T>(jobs: T, audit: T) {
	return [
		{
			resourceName: "jobs",
			port: jobs,
			limits,
			maxInFlight: 2,
			timeoutMs: 500,
		},
		{
			resourceName: "audit",
			port: audit,
			limits,
			maxInFlight: 2,
			timeoutMs: 500,
		},
	];
}

describe("provider-neutral Bindle queue bindings", () => {
	it("captures declared grants even when application code changes array helpers", () => {
		const map = Object.getOwnPropertyDescriptor(Array.prototype, "map");
		const filter = Object.getOwnPropertyDescriptor(Array.prototype, "filter");
		const iterator = Object.getOwnPropertyDescriptor(
			Array.prototype,
			Symbol.iterator,
		);
		let grants: ReturnType<typeof compileBindleQueueGrants>;
		try {
			Object.defineProperty(Array.prototype, "map", {
				configurable: true,
				writable: true,
				value: () => ["enqueue", "dequeue"],
			});
			Object.defineProperty(Array.prototype, "filter", {
				configurable: true,
				writable: true,
				value: () => [],
			});
			Object.defineProperty(Array.prototype, Symbol.iterator, {
				configurable: true,
				writable: true,
				value: function* () {},
			});
			grants = compileBindleQueueGrants(graph);
		} finally {
			if (map) Object.defineProperty(Array.prototype, "map", map);
			if (filter) Object.defineProperty(Array.prototype, "filter", filter);
			if (iterator)
				Object.defineProperty(Array.prototype, Symbol.iterator, iterator);
		}
		expect(grants).toEqual([
			{ resourceName: "audit", allow: ["enqueue"] },
			{ resourceName: "jobs", allow: ["enqueue", "dequeue"] },
		]);
	});
	it("routes named queues to distinct SQLite journals and enforces each declared grant", async () => {
		const f = sqliteQueues();
		try {
			const verify = vi.fn((_claim: BindleQueueClaim) => true);
			const app = createBindleQueueWitHost(graph, bindings(f.jobs, f.audit), {
				now: () => 1000,
				verify,
			});
			expect(app.grants).toEqual([
				{ resourceName: "audit", allow: ["enqueue"] },
				{ resourceName: "jobs", allow: ["enqueue", "dequeue"] },
			]);
			expect(
				(await app.queue("jobs").enqueue(request("abcdefghijklmn01"))).tag,
			).toBe("committed");
			const delivered = await app.queue("jobs").dequeue({
				operation: operation("abcdefghijklmn02"),
				maxMessages: 1,
				visibilityTimeoutMs: 10n,
			});
			expect(delivered.tag).toBe("committed");
			if (delivered.tag !== "committed") throw Error("delivery missing");
			expect(delivered.val[0]?.body).toEqual(new Uint8Array([0, 255, 7]));
			expect(
				(
					await app.queue("audit").dequeue({
						operation: operation("abcdefghijklmn03"),
						maxMessages: 1,
						visibilityTimeoutMs: 10n,
					})
				).tag,
			).toBe("unknown");
			const audit = await f.audit.dequeue({
				operation: { id: "v1.2000.abcdefghijklmn04", expiresAtMs: 2000 },
				maxMessages: 1,
				visibilityTimeoutMs: 10,
			});
			expect(audit.status).toBe("committed");
			if (audit.status !== "committed") throw Error("audit queue unavailable");
			expect(audit.value).toEqual([]);
			expect(
				verify.mock.calls.some(
					([claim]) =>
						claim.grant.resourceName === "jobs" && claim.port === f.jobs,
				),
			).toBe(true);
			expect(() => app.queue("missing")).toThrow(
				"bindle_queue.invalid_binding",
			);
			app.revoke();
			expect(
				(await app.queue("jobs").enqueue(request("abcdefghijklmn05"))).tag,
			).toBe("unknown");
		} finally {
			f.sqlite.close();
		}
	});
	it("fails closed for incomplete, duplicated or ambiguous queue graphs", () => {
		const f = sqliteQueues();
		try {
			const options = { now: () => 1000, verify: () => true };
			expect(() =>
				createBindleQueueWitHost(
					graph,
					bindings(f.jobs, f.audit).slice(0, 1),
					options,
				),
			).toThrow();
			expect(() =>
				createBindleQueueWitHost(graph, bindings(f.jobs, f.jobs), options),
			).toThrow();
			expect(() =>
				compileBindleQueueGrants({
					...graph,
					edges: [...graph.edges, { from: "web", to: "jobs" }],
				}),
			).toThrow();
			expect(() =>
				compileBindleQueueGrants({ ...graph, edges: graph.edges.slice(1) }),
			).toThrow();
			expect(() =>
				compileBindleQueueGrants({
					...graph,
					resources: {
						...graph.resources,
						jobs: {
							...graph.resources.jobs,
							declaredAllow: ["enqueue", "unknown"],
						},
					},
				}),
			).toThrow();
		} finally {
			f.sqlite.close();
		}
	});
	it("does not disclose a committed result when verification is revoked during the call", async () => {
		const f = sqliteQueues();
		try {
			const app = createBindleQueueWitHost(graph, bindings(f.jobs, f.audit), {
				now: () => 1000,
				verify: ({ request }) => request.phase === "dispatch",
			});
			expect(
				(await app.queue("jobs").enqueue(request("abcdefghijklmn06"))).tag,
			).toBe("unknown");
			const actual = await f.jobs.dequeue({
				operation: { id: "v1.2000.abcdefghijklmn07", expiresAtMs: 2000 },
				maxMessages: 1,
				visibilityTimeoutMs: 10,
			});
			expect(actual.status).toBe("committed");
			if (actual.status !== "committed") throw Error("delivery missing");
			expect(actual.value).toHaveLength(1);
		} finally {
			f.sqlite.close();
		}
	});
	it("checks the named port before dispatch and captures the declared grants", async () => {
		const f = sqliteQueues();
		try {
			const mutable = structuredClone(graph);
			const verify = vi.fn(({ grant, port }: BindleQueueClaim) =>
				grant.resourceName === "jobs" ? port === f.jobs : port === f.audit,
			);
			const app = createBindleQueueWitHost(mutable, bindings(f.audit, f.jobs), {
				now: () => 1000,
				verify,
			});
			mutable.resources.jobs.declaredAllow.length = 0;
			expect(
				app.grants.find((grant) => grant.resourceName === "jobs")?.allow,
			).toEqual(["enqueue", "dequeue"]);
			expect(
				(await app.queue("jobs").enqueue(request("abcdefghijklmn08"))).tag,
			).toBe("unknown");
			expect(verify).toHaveBeenCalled();
			const actual = await f.audit.dequeue({
				operation: { id: "v1.2000.abcdefghijklmn09", expiresAtMs: 2000 },
				maxMessages: 1,
				visibilityTimeoutMs: 10,
			});
			if (actual.status !== "committed") throw Error("audit queue unavailable");
			expect(actual.value).toEqual([]);
		} finally {
			f.sqlite.close();
		}
	});
	it("rejects an authorization that resolves after revocation", async () => {
		const f = sqliteQueues();
		try {
			let resolveVerify: ((value: boolean) => void) | undefined;
			const app = createBindleQueueWitHost(graph, bindings(f.jobs, f.audit), {
				now: () => 1000,
				verify: () =>
					new Promise<boolean>((resolve) => {
						resolveVerify = resolve;
					}),
			});
			const pending = app.queue("jobs").enqueue(request("abcdefghijklmn10"));
			await Promise.resolve();
			if (!resolveVerify) throw Error("verification did not start");
			app.revoke();
			resolveVerify(true);
			expect((await pending).tag).toBe("unknown");
			const actual = await f.jobs.dequeue({
				operation: { id: "v1.2000.abcdefghijklmn11", expiresAtMs: 2000 },
				maxMessages: 1,
				visibilityTimeoutMs: 10,
			});
			if (actual.status !== "committed") throw Error("jobs queue unavailable");
			expect(actual.value).toEqual([]);
		} finally {
			f.sqlite.close();
		}
	});
	it("routes through distinct remote WIT transports and verifies their identity", async () => {
		const f = sqliteQueues();
		try {
			const transport = (port: DurableQueue) =>
				createDurableQueueWitHost(port, {
					limits,
					now: () => 1000,
					maxInFlight: 2,
					timeoutMs: 500,
					authorize: () => true,
				});
			const jobs = transport(f.jobs);
			const audit = transport(f.audit);
			const app = createBindleRemoteQueueWitHost(graph, bindings(jobs, audit), {
				now: () => 1000,
				verify: ({ grant, port }) =>
					grant.resourceName === "jobs" ? port === jobs : port === audit,
			});
			expect(
				(await app.queue("jobs").enqueue(request("abcdefghijklmn12"))).tag,
			).toBe("committed");
			const delivery = await app.queue("jobs").dequeue({
				operation: operation("abcdefghijklmn13"),
				maxMessages: 1,
				visibilityTimeoutMs: 10n,
			});
			if (delivery.tag !== "committed")
				throw Error("remote delivery unavailable");
			expect(delivery.val[0]?.body).toEqual(new Uint8Array([0, 255, 7]));
			expect(
				(
					await app.queue("audit").dequeue({
						operation: operation("abcdefghijklmn14"),
						maxMessages: 1,
						visibilityTimeoutMs: 10n,
					})
				).tag,
			).toBe("unknown");
			app.revoke();
			expect(
				(await app.queue("jobs").enqueue(request("abcdefghijklmn15"))).tag,
			).toBe("unknown");
		} finally {
			f.sqlite.close();
		}
	});
	it("does not dispatch to a remote queue whose attested limits changed", async () => {
		const f = sqliteQueues();
		try {
			const transport = (port: DurableQueue) =>
				createDurableQueueWitHost(port, {
					limits,
					now: () => 1000,
					maxInFlight: 2,
					timeoutMs: 500,
					authorize: () => true,
				});
			const remoteBindings = bindings(
				transport(f.jobs),
				transport(f.audit),
			).map((binding) =>
				binding.resourceName === "jobs"
					? { ...binding, limits: { ...limits, payloadBytes: 31 } }
					: binding,
			);
			const app = createBindleRemoteQueueWitHost(graph, remoteBindings, {
				now: () => 1000,
				verify: () => true,
			});
			expect(
				(await app.queue("jobs").enqueue(request("abcdefghijklmn16"))).tag,
			).toBe("unknown");
			const actual = await f.jobs.dequeue({
				operation: { id: "v1.2000.abcdefghijklmn17", expiresAtMs: 2000 },
				maxMessages: 1,
				visibilityTimeoutMs: 10,
			});
			if (actual.status !== "committed") throw Error("jobs queue unavailable");
			expect(actual.value).toEqual([]);
		} finally {
			f.sqlite.close();
		}
	});
});
