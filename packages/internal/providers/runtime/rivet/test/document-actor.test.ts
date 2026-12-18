/* oxlint-disable anti-slop/no-unsafe-type-assertion, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type */
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import {
	AtomicDocumentOutcomeUnknown,
	createAtomicDocumentEngine,
	runEngineConformance,
} from "@hobo/data-core";
import { initializeSqliteDocumentDatabase } from "@hobo/data-sqlite/atomic-document";
import type { RawAccess } from "rivetkit/db";
import { expect, it } from "vitest";
import {
	createRivetDocumentActor,
	isRivetDocumentBinding,
	type RivetDocumentChange,
	type RivetDocumentContext,
} from "../src/document-actor.js";
import {
	createRivetDocumentClient,
	RivetDocumentClientError,
	type RivetDocumentTransport,
} from "../src/document-client.js";

function fixture() {
	const sqlite = new DatabaseSync(":memory:");
	const raw = {
		async execute(query: string, ...args: unknown[]) {
			return sqlite.prepare(query).all(...(args as SQLInputValue[]));
		},
		async transaction<T>(operation: (tx: RawAccess) => Promise<T> | T) {
			sqlite.exec("BEGIN IMMEDIATE");
			try {
				const result = await operation(raw as RawAccess);
				sqlite.exec("COMMIT");
				return result;
			} catch (error) {
				if (sqlite.isTransaction) sqlite.exec("ROLLBACK");
				throw error;
			}
		},
		async close() {
			sqlite.close();
		},
	};
	return { sqlite, raw: raw as RawAccess };
}
function actions(binding: ReturnType<typeof createRivetDocumentActor>) {
	return binding.actor.config.actions as {
		get(
			context: RivetDocumentContext,
			key: string,
		): Promise<{ found: boolean; value?: string }>;
		insert(
			context: RivetDocumentContext,
			key: string,
			value: string,
		): Promise<boolean>;
		transact(
			context: RivetDocumentContext,
			changes: readonly RivetDocumentChange[],
		): Promise<boolean>;
	};
}
const options = () => ({
	actorName: "documents",
	semanticDigest: `sha256:${"a".repeat(64)}`,
	maxInFlight: 1,
	timeoutMs: 30,
	authorize: () => true,
});

it("binds document operations to the exact actor and authorized instance", async () => {
	const f = fixture();
	await initializeSqliteDocumentDatabase(f.raw);
	const phases: string[] = [];
	const binding = createRivetDocumentActor({
		...options(),
		authorize: ({ actorKey, phase }) => {
			phases.push(phase);
			return actorKey.join("/") === "tenant/one";
		},
	});
	const actor = actions(binding);
	const context = { name: "documents", key: ["tenant", "one"], db: f.raw };
	try {
		expect(isRivetDocumentBinding(binding)).toBe(true);
		expect(isRivetDocumentBinding({ ...binding })).toBe(false);
		expect(await actor.insert(context, "schema", "v1")).toBe(true);
		expect(await actor.insert(context, "schema", "v2")).toBe(false);
		expect(
			await actor.transact(context, [
				{ kind: "set", key: "record", value: "value" },
				{ kind: "delete", key: "schema" },
			]),
		).toBe(true);
		expect(await actor.get(context, "record")).toEqual({
			found: true,
			value: "value",
		});
		expect(await actor.get(context, "schema")).toEqual({ found: false });
		await expect(
			actor.get({ ...context, key: ["tenant", "other"] }, "record"),
		).rejects.toThrow();
		expect(phases).toContain("dispatch");
		expect(phases).toContain("database");
		expect(phases).toContain("disclose");
	} finally {
		await f.raw.close();
	}
});

it("retains actor capacity until a timed-out transaction settles", async () => {
	const f = fixture();
	await initializeSqliteDocumentDatabase(f.raw);
	let release = () => {};
	const barrier = new Promise<void>((resolve) => {
		release = resolve;
	});
	let signal = () => {};
	const started = new Promise<void>((resolve) => {
		signal = resolve;
	});
	const delayed = {
		...f.raw,
		async transaction<T>(operation: (tx: RawAccess) => Promise<T> | T) {
			signal();
			await barrier;
			return f.raw.transaction(operation);
		},
	};
	const actor = actions(createRivetDocumentActor(options()));
	const context = { name: "documents", key: ["tenant", "one"], db: delayed };
	try {
		const pending = actor.transact(context, [
			{ kind: "set", key: "record", value: "value" },
		]);
		await started;
		await expect(pending).rejects.toBeInstanceOf(AtomicDocumentOutcomeUnknown);
		await expect(actor.get(context, "record")).rejects.toThrow(
			"rivet_document.capacity",
		);
		release();
		await expect
			.poll(
				async () => {
					try {
						return await actor.get(context, "record");
					} catch {
						return undefined;
					}
				},
				{ timeout: 1000, interval: 10 },
			)
			.toEqual({ found: false });
	} finally {
		release();
		await f.raw.close();
	}
});

it("does not disclose a committed result after authorization is revoked", async () => {
	const f = fixture();
	await initializeSqliteDocumentDatabase(f.raw);
	let allowed = true;
	const revoking = {
		...f.raw,
		async execute<
			TRow extends Record<string, unknown> = Record<string, unknown>,
		>(query: string, ...args: unknown[]): Promise<TRow[]> {
			const result = await f.raw.execute<TRow>(query, ...args);
			if (query.startsWith("INSERT")) allowed = false;
			return result;
		},
	};
	const actor = actions(
		createRivetDocumentActor({ ...options(), authorize: () => allowed }),
	);
	const context = { name: "documents", key: ["tenant", "one"], db: revoking };
	try {
		await expect(
			actor.insert(context, "record", "value"),
		).rejects.toBeInstanceOf(AtomicDocumentOutcomeUnknown);
		expect(
			(
				await f.raw.execute(
					"SELECT document_value FROM hobo_documents WHERE document_key = ?",
					"record",
				)
			)[0]?.document_value,
		).toBe("value");
	} finally {
		await f.raw.close();
	}
});

it("bounds an asynchronous authorization callback until it settles", async () => {
	const f = fixture();
	await initializeSqliteDocumentDatabase(f.raw);
	let release = () => {};
	const pending = new Promise<boolean>((resolve) => {
		release = () => resolve(false);
	});
	let synchronous = false;
	const asyncDecision = Object.create(null);
	asyncDecision.value = pending;
	const actor = actions(
		createRivetDocumentActor({
			...options(),
			authorize: () => (synchronous ? true : asyncDecision.value),
		}),
	);
	const context = { name: "documents", key: ["tenant", "one"], db: f.raw };
	try {
		await expect(actor.get(context, "record")).rejects.toThrow();
		await expect(actor.get(context, "record")).rejects.toThrow(
			"rivet_document.capacity",
		);
		synchronous = true;
		release();
		await expect
			.poll(
				async () => {
					try {
						return await actor.get(context, "record");
					} catch {
						return undefined;
					}
				},
				{ timeout: 1000, interval: 10 },
			)
			.toEqual({ found: false });
	} finally {
		release();
		await f.raw.close();
	}
});

it("does not consume capacity for malformed actor keys", async () => {
	const f = fixture();
	await initializeSqliteDocumentDatabase(f.raw);
	const actor = actions(createRivetDocumentActor(options()));
	try {
		await expect(
			actor.get({ name: "documents", key: [], db: f.raw }, "record"),
		).rejects.toThrow("rivet_document.invalid_context");
		expect(
			await actor.get(
				{ name: "documents", key: ["tenant", "one"], db: f.raw },
				"record",
			),
		).toEqual({ found: false });
	} finally {
		await f.raw.close();
	}
});

it("runs the document-engine contract through the actor and checked client", async () => {
	const f = fixture();
	await initializeSqliteDocumentDatabase(f.raw);
	const binding = createRivetDocumentActor({ ...options(), timeoutMs: 1000 });
	const actor = actions(binding);
	const context = { name: "documents", key: ["tenant", "one"], db: f.raw };
	const transport: RivetDocumentTransport = {
		get: (key) => actor.get(context, key),
		insert: (key, value) => actor.insert(context, key, value),
		transact: (changes) => actor.transact(context, changes),
	};
	try {
		const executor = createRivetDocumentClient({
			actorName: "documents",
			actorId: "actor-1",
			actorKey: context.key,
			semanticDigest: binding.semanticDigest,
			transport,
			maxInFlight: 2,
			timeoutMs: 1000,
			verify: ({ actorKey, transport: actual }) =>
				actorKey.join("/") === "tenant/one" && actual === transport,
		});
		const report = await runEngineConformance({
			engine: { create: () => createAtomicDocumentEngine(executor) },
			now: "2026-12-02T00:00:00.000Z",
		});
		expect(report.outcome).toBe("pass");
		const key = "記録-😀";
		const value = "こんにちは 🌍 e\u0301";
		expect(await executor.insertIfAbsent(key, value)).toBe(true);
		expect(await executor.get(key)).toBe(value);
		const malformed = String.fromCharCode(0xd800);
		await expect(
			executor.insertIfAbsent("invalid", malformed),
		).rejects.toMatchObject({
			code: "invalid",
		});
		await expect(
			actor.insert(context, "invalid", malformed),
		).rejects.toMatchObject({
			code: "invalid",
		});
		expect(await executor.get("invalid")).toBeUndefined();
	} finally {
		await f.raw.close();
	}
});

it("enforces the transport deadline before dispatch and before disclosure", async () => {
	const pause = new Int32Array(new SharedArrayBuffer(4));
	const records = new Map<string, string>();
	let slowPhase: "dispatch" | "disclose" | "none" = "dispatch";
	let stallBeforeWork = false;
	const transport: RivetDocumentTransport = {
		async get(key) {
			const value = records.get(key);
			return value === undefined ? { found: false } : { found: true, value };
		},
		async insert(key, value) {
			records.set(key, value);
			return true;
		},
		async transact() {
			return true;
		},
	};
	const executor = createRivetDocumentClient({
		actorName: "documents",
		actorId: "actor-1",
		actorKey: ["tenant", "one"],
		semanticDigest: `sha256:${"a".repeat(64)}`,
		transport,
		maxInFlight: 1,
		timeoutMs: 100,
		verify: ({ phase }) => {
			if (phase === slowPhase) Atomics.wait(pause, 0, 0, 150);
			if (phase === "dispatch" && stallBeforeWork)
				queueMicrotask(() => Atomics.wait(pause, 0, 0, 150));
			return true;
		},
	});
	await expect(
		executor.insertIfAbsent("before", "value"),
	).rejects.toMatchObject({
		code: "unavailable",
	});
	expect(records.has("before")).toBe(false);
	slowPhase = "disclose";
	await expect(
		executor.insertIfAbsent("after", "value"),
	).rejects.toBeInstanceOf(AtomicDocumentOutcomeUnknown);
	expect(records.get("after")).toBe("value");
	slowPhase = "none";
	stallBeforeWork = true;
	await expect(
		executor.insertIfAbsent("queued", "value"),
	).rejects.toMatchObject({
		code: "unavailable",
	});
	expect(records.has("queued")).toBe(false);
});

it("reports a lost reply as unknown and retains transport capacity until settlement", async () => {
	const f = fixture();
	await initializeSqliteDocumentDatabase(f.raw);
	const binding = createRivetDocumentActor({ ...options(), timeoutMs: 1000 });
	const actor = actions(binding);
	const context = { name: "documents", key: ["tenant", "one"], db: f.raw };
	let release = () => {};
	const barrier = new Promise<void>((resolve) => {
		release = resolve;
	});
	let started = () => {};
	const committed = new Promise<void>((resolve) => {
		started = resolve;
	});
	const transport: RivetDocumentTransport = {
		get: (key) => actor.get(context, key),
		insert: (key, value) => actor.insert(context, key, value),
		async transact(changes) {
			const result = await actor.transact(context, changes);
			started();
			await barrier;
			return result;
		},
	};
	try {
		const executor = createRivetDocumentClient({
			actorName: "documents",
			actorId: "actor-1",
			actorKey: context.key,
			semanticDigest: binding.semanticDigest,
			transport,
			maxInFlight: 1,
			timeoutMs: 30,
			verify: () => true,
		});
		const pending = executor.transact([{ key: "record", value: "committed" }]);
		await committed;
		await expect(pending).rejects.toBeInstanceOf(AtomicDocumentOutcomeUnknown);
		await expect(executor.get("record")).rejects.toMatchObject({
			code: "capacity",
		});
		release();
		await expect
			.poll(
				async () => {
					try {
						return await executor.get("record");
					} catch {
						return undefined;
					}
				},
				{ timeout: 1000, interval: 10 },
			)
			.toBe("committed");
	} finally {
		release();
		await f.raw.close();
	}
});

it("does not disclose a response after transport authority is revoked", async () => {
	const f = fixture();
	await initializeSqliteDocumentDatabase(f.raw);
	const binding = createRivetDocumentActor({ ...options(), timeoutMs: 1000 });
	const actor = actions(binding);
	const context = { name: "documents", key: ["tenant", "one"], db: f.raw };
	let authorized = true;
	const transport: RivetDocumentTransport = {
		get: (key) => actor.get(context, key),
		async insert(key, value) {
			const result = await actor.insert(context, key, value);
			authorized = false;
			return result;
		},
		transact: (changes) => actor.transact(context, changes),
	};
	try {
		const executor = createRivetDocumentClient({
			actorName: "documents",
			actorId: "actor-1",
			actorKey: context.key,
			semanticDigest: binding.semanticDigest,
			transport,
			maxInFlight: 1,
			timeoutMs: 1000,
			verify: () => authorized,
		});
		await expect(
			executor.insertIfAbsent("record", "value"),
		).rejects.toBeInstanceOf(AtomicDocumentOutcomeUnknown);
		expect(await actor.get(context, "record")).toEqual({
			found: true,
			value: "value",
		});
		await expect(executor.get("record")).rejects.toBeInstanceOf(
			RivetDocumentClientError,
		);
	} finally {
		await f.raw.close();
	}
});
