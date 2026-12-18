import { type JsonValue, parseEventEnvelope } from "@hobo/core";
import { expect, it, vi } from "vitest";
import { sha256Hex } from "../../src/promotion/journal.js";
import { createIncidentDispatcher } from "../../src/telemetry/dispatcher.js";
import { createClock, createJournal } from "../journal.js";

type Options = Parameters<typeof createIncidentDispatcher>[0];
type Message = ReturnType<Options["store"]["leaseMessages"]>[number];
const signal = new AbortController().signal;

function host(count = 1) {
	const journal = createJournal(createClock(), "reconcile");
	const pages: JsonValue[] = [];
	const reviews: string[] = [];
	const queues = new Map<string, Message[]>();
	let lost = false;
	const counters = new Map<string, bigint>();
	const holders = new Map<string, string>();
	const claims = new Map<string, { leaseId: string; leaseFence: bigint }>();
	const store: Options["store"] = {
		...journal,
		acquireActorLease: ({ key, holderId }) => {
			if (holders.has(key)) throw Error("Busy");
			const fenceToken = (counters.get(key) ?? 0n) + 1n;
			counters.set(key, fenceToken);
			holders.set(key, holderId);
			return { fenceToken };
		},
		releaseActorLease: (key, id, fenceToken) => {
			if (holders.get(key) !== id || counters.get(key) !== fenceToken)
				throw Error("Stale");
			holders.delete(key);
		},
		leaseMessages: ({ queueName, maxMessages, leaseId, leaseFence }) => {
			const batch = queues.get(queueName)?.slice(0, maxMessages) ?? [];
			for (const item of batch)
				claims.set(item.messageId, { leaseId, leaseFence });
			return batch;
		},
		completeMessage: (id, lease, fence, attempt) => {
			if (lost) {
				lost = false;
				return false;
			}
			const claim = claims.get(id);
			if (
				claim?.leaseId !== lease ||
				claim.leaseFence !== fence ||
				attempt !== 1
			)
				return false;
			for (const messages of queues.values()) {
				if (messages[0]?.messageId !== id) continue;
				claims.delete(id);
				messages.shift();
				return true;
			}
			return false;
		},
		async commit(request) {
			const result = await journal.commit(request);
			for (const event of result.appended) parseEventEnvelope(event);
			return {
				...result,
				effects: (request.effects ?? []).map((effect) => {
					if (effect.kind !== "outbox") throw Error("Expected escalation");
					pages.push(effect.payload);
					return {
						kind: effect.kind,
						id: String(pages.length),
						idempotencyKey: effect.idempotencyKey,
						deduped: false,
					};
				}),
			};
		},
	};
	const routes = Array.from({ length: count }, (_, i) => {
		const queueName = `queue-${i}`;
		queues.set(queueName, []);
		return {
			tenant: `tenant-${i}`,
			binding: sha256Hex(queueName),
			queueName,
			onCall: `page-${i}`,
			reviewOnce: async (event) => {
				reviews.push(event.key);
				if (event.signal === "infrastructure")
					throw Error("redact-provider-secret");
				return "accepted" as const;
			},
		} satisfies Options["routes"][number];
	});
	const worker = (
		registered: Options["routes"] = routes,
		leaseId = "worker",
		leaseFence = 1n,
	) =>
		createIncidentDispatcher({
			store,
			actor: { kind: "service", id: "sre" },
			leaseId,
			leaseFence,
			routes: registered,
		});
	function send(
		i: number,
		seq: number,
		cause = "application",
		transition = "investigate",
		incident = sha256Hex("i"),
	) {
		const route = routes[i];
		if (!route) throw Error("No route");
		const evidence = sha256Hex(String(seq));
		const key = sha256Hex(JSON.stringify([incident, evidence, transition]));
		queues.get(route.queueName)?.push({
			queueName: route.queueName,
			messageId: sha256Hex(JSON.stringify([route.queueName, key])),
			idempotencyKey: key,
			deliveryAttempt: 1,
			body: {
				binding: route.binding,
				incident,
				signal: cause,
				transition,
				key,
				row: { seq, evidence, observedAtMs: (seq - 1) * 60000 },
			},
		});
	}
	return {
		worker,
		counters,
		holders,
		store,
		send,
		reviews,
		pages,
		routes,
		loseAck: () => {
			lost = true;
		},
	};
}

it("replays a lost acknowledgement, separates causes, pages through the durable outbox and reopens with a new identity", async () => {
	const { worker, send, reviews, pages, loseAck } = host();
	send(0, 1);
	send(0, 2);
	send(0, 3, "infrastructure");
	send(0, 4, "mixed", "escalate");
	send(0, 5, "application", "verify-recovery");
	send(0, 6, "application", "investigate", sha256Hex("reopened"));
	send(0, 7, "unexpected");
	loseAck();
	for (const expected of [
		"retry",
		"duplicate",
		"duplicate",
		"unavailable",
		"escalated",
		"accepted",
		"accepted",
		"refused",
		"idle",
	]) {
		expect((await worker().dispatch(signal))[0]?.status).toBe(expected);
	}
	expect(new Set(reviews).size).toBe(4);
	expect(reviews).toHaveLength(4);
	expect(pages).toHaveLength(3);
	expect(JSON.stringify(pages)).not.toMatch(
		/redact-provider-secret|unexpected/,
	);
});

it("shares the work budget across targets and retires a target across restarts", async () => {
	const { worker, send, reviews, routes } = host(9);
	for (let i = 1; i <= 60; i++) send(0, i);
	send(8, 1);
	const first = worker();
	expect(await first.dispatch(signal)).toHaveLength(8);
	expect(await first.dispatch(signal)).toHaveLength(1);
	expect(new Set(reviews).size).toBe(2);
	const route = routes[0];
	if (!route) throw Error("No route");
	await first.retire(route.binding);
	expect((await worker().dispatch(signal))[0]?.status).toBe("stopped");
	first.close();
	expect(await first.dispatch(signal)).toEqual([]);
	expect(() => worker([route, route])).toThrow("ambiguous");
});

it("cancels an in-flight provider on shutdown and leaves its lease recoverable", async () => {
	const { worker, send, routes, pages } = host();
	send(0, 1);
	const route = routes[0];
	if (!route) throw Error("No route");
	const active = worker([
		{ ...route, reviewOnce: async () => new Promise(() => {}) },
	]);
	const running = active.dispatch(signal);
	active.close();
	expect((await running)[0]?.status).toBe("stopped");
	expect((await worker().dispatch(signal))[0]?.status).toBe("accepted");
	expect(pages).toHaveLength(0);
});

it("pages on deadline even when a provider ignores cancellation", async () => {
	const { worker, send, routes, pages } = host();
	const route = routes[0];
	if (!route) throw Error("No route");
	const active = worker([
		{ ...route, reviewOnce: async () => new Promise(() => {}) },
	]);
	send(0, 1);
	vi.useFakeTimers();
	try {
		const running = active.dispatch(signal);
		await vi.advanceTimersByTimeAsync(10000);
		expect((await running)[0]?.status).toBe("unavailable");
		expect(pages).toHaveLength(1);
		expect((await worker().dispatch(signal))[0]?.status).toBe("idle");
	} finally {
		active.close();
		vi.useRealTimers();
	}
});

it("resumes each turn across reordered registrations and nonconsecutive lease fences", async () => {
	const { worker, send, routes, reviews, counters, holders } = host(128);
	for (let i = 0; i < 128; i++) send(i, 1);
	for (let i = 2; i <= 80; i++) send(0, i);
	for (let turn = 0; turn < 16; turn++) {
		const next = worker(
			turn % 2 ? routes : [...routes].reverse(),
			`worker-${turn}`,
			BigInt(1 + turn * 16),
		);
		const results = await next.dispatch(signal);
		expect(results).toHaveLength(8);
		expect(results.every((item) => item.status === "accepted")).toBe(true);
		next.close();
	}
	expect(new Set(reviews).size).toBe(128);
	expect(holders.size).toBe(0);
	expect([...counters.values()]).toEqual([16n]);
	expect([...counters.keys()][0]).toMatch(
		/^cd\.incident\.rotation\/[0-9a-f]{64}$/,
	);
});
it("requires durable rotation only for multi-batch registries", async () => {
	const { worker, store, routes } = host(9);
	delete store.acquireActorLease;
	expect(() => worker()).toThrow("durable incident rotation");
	expect(await worker(routes.slice(0, 8)).dispatch(signal)).toHaveLength(8);
});
it("fails before leasing queue work if the turn cannot be reserved", async () => {
	const { worker, store, reviews, send } = host(9);
	send(0, 1);
	const lease = vi.spyOn(store, "leaseMessages");
	const acquire = store.acquireActorLease;
	if (!acquire) throw Error("Missing lease");
	store.acquireActorLease = () => {
		throw Error("Busy");
	};
	await expect(worker().dispatch(signal)).rejects.toThrow("Busy");
	expect(lease).not.toHaveBeenCalled();
	store.acquireActorLease = acquire;
	await worker().dispatch(signal);
	expect(reviews).toHaveLength(1);
});

it("separates rotation keys across tenants and reserves distinct concurrent batches", async () => {
	const { worker, routes, counters, holders } = host(9);
	const [a, b] = await Promise.all([
		worker().dispatch(signal),
		worker(routes, "worker-b", 2n).dispatch(signal),
	]);
	expect(new Set([...a, ...b].map((item) => item.binding)).size).toBe(9);
	expect([...counters.values()]).toEqual([2n]);
	await worker(routes.map((route) => ({ ...route, tenant: "other" }))).dispatch(
		signal,
	);
	expect([...counters.values()]).toEqual([2n, 1n]);
	expect(holders.size).toBe(0);
});
