import { DURABLE_QUEUE_MAX_LIMITS, type DurableQueue } from "@hobo/core";
import { createDurableQueueWitHost } from "@hobo/runtime-core/durable-queue-host";
import { createRivetDurableQueueActor } from "@hobo/runtime-rivet";
import { expect, test } from "vitest";
import {
	createRivetHttpWitQueueApplication,
	isRivetHttpWitQueueApplication,
} from "../src/rivet-http-wit-queue.js";

const limits = {
	...DURABLE_QUEUE_MAX_LIMITS,
	payloadBytes: 16,
	operationWindowMs: 5000,
};
const operation = { id: "v1.2000.abcdefghijklmn01", expiresAtMs: 2000n };
function fixture() {
	let allowed = true;
	let enqueues = 0;
	let dequeues = 0;
	const queue = createRivetDurableQueueActor({
		actorName: "jobs",
		queueKey: "jobs",
		semanticDigest: `sha256:${"a".repeat(64)}`,
		allow: ["enqueue"],
		limits,
		now: () => 1000,
		maxInFlight: 2,
		timeoutMs: 100,
		authorize: () => true,
	});
	const port: DurableQueue = {
		limits: async () => ({ status: "available", value: limits }),
		enqueue: async (input) => {
			enqueues++;
			return {
				status: "committed",
				value: {
					messageId: "m1",
					idempotencyKey: input.message.idempotencyKey,
				},
			};
		},
		dequeue: async () => {
			dequeues++;
			return { status: "committed", value: [] };
		},
		complete: async () => ({ status: "rejected", code: "lease-lost" }),
		release: async () => ({ status: "rejected", code: "lease-lost" }),
		extendLease: async () => ({ status: "rejected", code: "lease-lost" }),
	};
	const transport = createDurableQueueWitHost(port, {
		limits,
		now: () => 1000,
		maxInFlight: 2,
		timeoutMs: 100,
		authorize: () => true,
	});
	const options = {
		actorName: "web",
		queue,
		transport,
		now: () => 1000,
		maxInFlight: 2,
		timeoutMs: 100,
		verifyScope: () => allowed,
		authorizeHttp: ({ actorKey }: { actorKey: readonly string[] }) =>
			actorKey[0] === "tenant-a",
		authorizeQueue: () => true,
		application: (host: typeof transport) => async () =>
			Response.json(
				await host.enqueue({
					operation,
					message: {
						idempotencyKey: "job",
						body: new Uint8Array([0, 255]),
						attributes: [],
					},
				}),
			),
	};
	return {
		queue,
		transport,
		options,
		calls: () => ({ enqueues, dequeues }),
		revoke: () => {
			allowed = false;
		},
	};
}

test("the HTTP application receives a queue host scoped to its actor and grant", async () => {
	const f = fixture();
	const app = createRivetHttpWitQueueApplication(f.options);
	expect(isRivetHttpWitQueueApplication(app)).toBe(true);
	expect(isRivetHttpWitQueueApplication({ ...app })).toBe(false);
	const denied = await app.http.handle(
		{ name: "web", key: ["tenant-b"], vars: {} },
		new Request("https://example.test/"),
	);
	expect(denied.status).toBe(403);
	expect(f.calls().enqueues).toBe(0);
	const response = await app.http.handle(
		{ name: "web", key: ["tenant-a"], vars: {} },
		new Request("https://example.test/"),
	);
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({
		tag: "committed",
		val: { messageId: "m1" },
	});
	expect(
		(
			await app.host.dequeue({
				operation,
				maxMessages: 1,
				visibilityTimeoutMs: 10n,
			})
		).tag,
	).toBe("unknown");
	expect(f.calls()).toEqual({ enqueues: 1, dequeues: 0 });
});

test("scope denial and revocation prevent transport dispatch", async () => {
	const f = fixture();
	expect(() =>
		createRivetHttpWitQueueApplication({
			...f.options,
			verifyScope: () => false,
		}),
	).toThrow("RIVET_SOURCE_UNVERIFIED");
	const app = createRivetHttpWitQueueApplication(f.options);
	f.revoke();
	expect(isRivetHttpWitQueueApplication(app)).toBe(false);
	expect(
		(
			await app.host.enqueue({
				operation,
				message: {
					idempotencyKey: "job",
					body: new Uint8Array([1]),
					attributes: [],
				},
			})
		).tag,
	).toBe("unknown");
	expect(f.calls().enqueues).toBe(0);
});

test("the application captures own-data options without invoking getters or proxy traps", () => {
	const f = fixture();
	let touched = false;
	const proxied = new Proxy(f.options, {
		get() {
			touched = true;
			throw new Error("proxy trap");
		},
	});
	expect(() => createRivetHttpWitQueueApplication(proxied)).toThrow(
		"RIVET_SOURCE_INVALID",
	);
	expect(touched).toBe(false);
	const accessor = { ...f.options };
	Object.defineProperty(accessor, "application", {
		enumerable: true,
		get() {
			touched = true;
			throw new Error("getter");
		},
	});
	expect(() => createRivetHttpWitQueueApplication(accessor)).toThrow(
		"RIVET_SOURCE_INVALID",
	);
	expect(touched).toBe(false);
});

test("scope revocation during disclosure hides a committed queue receipt", async () => {
	const f = fixture();
	let entered!: () => void;
	let release!: () => void;
	const waiting = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const app = createRivetHttpWitQueueApplication({
		...f.options,
		authorizeQueue: async ({ phase }) => {
			if (phase === "disclose") {
				entered();
				await gate;
			}
			return true;
		},
	});
	const pending = app.host.enqueue({
		operation,
		message: {
			idempotencyKey: "job",
			body: new Uint8Array([1]),
			attributes: [],
		},
	});
	await waiting;
	f.revoke();
	release();
	expect(await pending).toMatchObject({ tag: "unknown", val: operation });
	expect(f.calls().enqueues).toBe(1);
});
