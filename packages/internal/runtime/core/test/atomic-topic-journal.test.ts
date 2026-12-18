import { durableMessagingOperation } from "@hobo/core";
import { describe, expect, it } from "vitest";
import type { AtomicTopicStore } from "../src/atomic-topic-journal.js";
import { createAtomicDurableTopicJournalStore } from "../src/atomic-topic-journal.js";
import { runDurableTopicJournalWithStore } from "../src/durable-topic-journal.js";
import { reduceDurableTopic } from "../src/durable-topic-reducer.js";

interface TopicRequest {
	readonly operation: Readonly<Record<string, never>>;
	readonly topic: string;
}

function fixture() {
	let revision = 0;
	let bytes: Uint8Array | undefined;
	let loseReply = false;
	let unavailable = false;
	const store: AtomicTopicStore = {
		async load() {
			if (unavailable) return { status: "unavailable" };
			return bytes === undefined
				? { status: "missing" }
				: { status: "available", revision, bytes: bytes.slice() };
		},
		async compareAndSwap(expected, next) {
			if (expected !== revision) return { status: "unknown" };
			bytes = next.slice();
			revision += 1;
			if (loseReply) {
				loseReply = false;
				return { status: "unknown" };
			}
			return { status: "committed" };
		},
	};
	const journal = createAtomicDurableTopicJournalStore(store);
	const apply = (
		id: string,
		method: string,
		request: TopicRequest,
		options: {
			timestamp?: number;
			tenant?: string;
			digest?: string;
			authorized?: boolean;
		} = {},
	) =>
		runDurableTopicJournalWithStore(
			journal,
			{
				operation: durableMessagingOperation(10_000, id.padStart(16, "0")),
				scope: { tenant: options.tenant ?? "tenant", instance: "app" },
				semanticDigest: `sha256:${(options.digest ?? "a").repeat(64)}`,
				method,
				request: new TextEncoder().encode(JSON.stringify(request)),
			},
			() => options.timestamp ?? 1_000,
			() => options.authorized ?? true,
			(state, now, encoded) =>
				reduceDurableTopic(
					state,
					method,
					JSON.parse(Buffer.from(encoded, "base64").toString()),
					now,
				),
		);
	return {
		apply,
		lose: () => {
			loseReply = true;
		},
		setUnavailable: () => {
			unavailable = true;
		},
	};
}

describe("atomic durable topic journal", () => {
	it("replays a lost commit exactly once and rejects changed requests", async () => {
		const f = fixture();
		const topic = { operation: {}, topic: "orders" };
		f.lose();
		expect(await f.apply("1", "ensure-topic", topic)).toMatchObject({
			status: "unknown",
		});
		expect(await f.apply("1", "ensure-topic", topic)).toEqual({
			status: "committed",
			value: '{"topic":"orders"}',
		});
		expect(
			await f.apply("1", "ensure-topic", { ...topic, topic: "other" }),
		).toEqual({ status: "rejected", code: "operation-conflict" });
	});
	it("isolates scope and semantic pins and rejects clock regression", async () => {
		const f = fixture();
		const topic = { operation: {}, topic: "orders" };
		expect(await f.apply("1", "ensure-topic", topic)).toMatchObject({
			status: "committed",
		});
		for (const options of [
			{ tenant: "other" },
			{ digest: "b" },
			{ timestamp: 999 },
			{ authorized: false },
		])
			expect(await f.apply("2", "ensure-topic", topic, options)).toMatchObject({
				status: "unknown",
			});
		expect(
			await f.apply("1", "ensure-topic", topic, { timestamp: 10_000 }),
		).toMatchObject({ status: "expired" });
	});
	it("does not report success when storage is unavailable or competing mutations race", async () => {
		const f = fixture();
		const topic = { operation: {}, topic: "orders" };
		const results = await Promise.all([
			f.apply("1", "ensure-topic", topic),
			f.apply("2", "ensure-topic", topic),
		]);
		expect(results.map((result) => result.status).sort()).toEqual([
			"committed",
			"unknown",
		]);
		f.setUnavailable();
		expect(await f.apply("3", "ensure-topic", topic)).toMatchObject({
			status: "unknown",
		});
	});
	it("never commits a snapshot beyond its storage bound", async () => {
		let writes = 0;
		const journal = createAtomicDurableTopicJournalStore({
			async load() {
				return { status: "missing" };
			},
			async compareAndSwap() {
				writes += 1;
				return { status: "committed" };
			},
		});
		const operation = durableMessagingOperation(10_000, "0000000000000001");
		const result = await runDurableTopicJournalWithStore(
			journal,
			{
				operation,
				scope: { tenant: "tenant", instance: "app" },
				semanticDigest: `sha256:${"a".repeat(64)}`,
				method: "test",
				request: new Uint8Array(),
			},
			() => 1_000,
			() => true,
			() => ({
				status: "committed",
				value: "ok",
				state: "x".repeat(256 * 1024),
			}),
		);
		expect(result).toEqual({ status: "unknown", operation });
		expect(writes).toBe(0);
	});
	it("fails closed on a corrupt stored snapshot", async () => {
		const journal = createAtomicDurableTopicJournalStore({
			async load() {
				return {
					status: "available",
					revision: 1,
					bytes: new TextEncoder().encode('{"digest":null}'),
				};
			},
			async compareAndSwap() {
				throw new Error("must not write");
			},
		});
		const operation = durableMessagingOperation(10_000, "0000000000000001");
		expect(
			await runDurableTopicJournalWithStore(
				journal,
				{
					operation,
					scope: { tenant: "tenant", instance: "app" },
					semanticDigest: `sha256:${"a".repeat(64)}`,
					method: "test",
					request: new Uint8Array(),
				},
				() => 1_000,
				() => true,
				() => ({ status: "committed", value: "ok", state: "{}" }),
			),
		).toEqual({ status: "unknown", operation });
	});
});
