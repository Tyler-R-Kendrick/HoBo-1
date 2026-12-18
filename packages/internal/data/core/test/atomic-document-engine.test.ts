import { describe, expect, it } from "vitest";
import {
	type AtomicDocumentChange,
	type AtomicDocumentExecutor,
	AtomicDocumentOutcomeUnknown,
	compileBindleDocumentGrants,
	createAtomicDocumentEngine,
	createBindleDocumentRecordScope,
	DocumentRecordAccessDenied,
	DocumentRecordReadUnavailable,
	inspectAtomicDocumentEngine,
	scopeAtomicDocumentRecords,
} from "../src/atomic-document-engine.js";
import {
	encodeRecordKey,
	parseCanonicalRecord,
	parseDatasetSchema,
} from "../src/canonical.js";
import { runEngineConformance } from "../src/conformance.js";
import { upsertMutation } from "../src/envelope.js";

function memory() {
	const values = new Map<string, string>();
	let fail: "before" | "after" | undefined;
	const executor: AtomicDocumentExecutor = {
		async get(key) {
			return values.get(key);
		},
		async insertIfAbsent(key, value) {
			if (values.has(key)) return false;
			values.set(key, value);
			return true;
		},
		async transact(changes: readonly AtomicDocumentChange[]) {
			if (fail === "before") throw Error("lost before dispatch");
			const next = new Map(values);
			for (const change of changes) {
				if (change.value === undefined) next.delete(change.key);
				else next.set(change.key, change.value);
			}
			values.clear();
			for (const [key, value] of next) values.set(key, value);
			if (fail === "after") throw Error("lost response after commit");
		},
	};
	return {
		executor,
		fail(value: "before" | "after" | undefined) {
			fail = value;
		},
	};
}
const schema = parseDatasetSchema({
	name: "orders",
	version: 1,
	fields: [
		{ name: "id", type: "string", nullable: false },
		{ name: "qty", type: "int64", nullable: false },
	],
	keyFields: ["id"],
	open: false,
});
function mutation(id: string, qty: string) {
	const record = parseCanonicalRecord(schema, { id, qty });
	return upsertMutation("tenant-a", encodeRecordKey(schema, record), record);
}

describe("atomic document engine", () => {
	it("attests the actual engine and its executor without accepting copies", () => {
		const store = memory();
		const engine = createAtomicDocumentEngine(store.executor);
		expect(inspectAtomicDocumentEngine(engine)).toEqual({
			executor: store.executor,
			records: engine.records,
		});
		expect(inspectAtomicDocumentEngine({ ...engine })).toBeUndefined();
		expect(inspectAtomicDocumentEngine(new Proxy(engine, {}))).toBeUndefined();
		expect(Object.isFrozen(engine.declaration.ports)).toBe(true);
		expect(Object.isFrozen(engine.declaration.typeMapping.edges)).toBe(true);
	});
	it("passes every applicable canonical data-engine conformance case", async () => {
		const report = await runEngineConformance({
			engine: { create: () => createAtomicDocumentEngine(memory().executor) },
			now: "2026-12-02T00:00:00.000Z",
			onFailure: (id, error) => console.error(id, error),
		});
		expect(report.outcome).toBe("pass");
		for (const id of [
			"datasets.ensure-idempotent",
			"records.round-trip-canonical",
			"records.tenants-are-isolated",
			"records.key-must-match-record",
			"records.keys-are-canonical",
			"records.oversize-record-refuses-the-batch",
		]) {
			expect(
				report.results.find((result) => result.caseId === id)?.status,
			).toBe("pass");
		}
	});
	it("reports lost transaction responses as unknown and leaves a recoverable atomic result", async () => {
		const store = memory();
		const engine = createAtomicDocumentEngine(store.executor);
		await engine.datasets.ensureDataset(schema);
		const one = mutation("one", "1");
		const two = mutation("two", "2");
		store.fail("after");
		await expect(
			engine.records.write({ dataset: "orders", mutations: [one, two] }),
		).rejects.toBeInstanceOf(AtomicDocumentOutcomeUnknown);
		store.fail(undefined);
		expect(
			await engine.records.read({
				dataset: "orders",
				tenant: "tenant-a",
				key: one.key,
			}),
		).toEqual(one.record);
		expect(
			await engine.records.read({
				dataset: "orders",
				tenant: "tenant-a",
				key: two.key,
			}),
		).toEqual(two.record);
	});
	it("validates the entire batch before dispatch and preserves earlier records", async () => {
		const store = memory();
		const engine = createAtomicDocumentEngine(store.executor);
		await engine.datasets.ensureDataset(schema);
		const one = mutation("one", "1");
		await engine.records.write({ dataset: "orders", mutations: [one] });
		const two = mutation("two", "2");
		const bad = { ...two, key: one.key };
		await expect(
			engine.records.write({ dataset: "orders", mutations: [two, bad] }),
		).rejects.toThrow();
		expect(
			await engine.records.read({
				dataset: "orders",
				tenant: "tenant-a",
				key: one.key,
			}),
		).toEqual(one.record);
		expect(
			await engine.records.read({
				dataset: "orders",
				tenant: "tenant-a",
				key: two.key,
			}),
		).toBeUndefined();
	});
	it("captures a batch before waiting for the dataset lookup", async () => {
		const store = memory();
		let continueRead: (() => void) | undefined;
		let started: (() => void) | undefined;
		let hold = false;
		const reached = new Promise<void>((resolve) => {
			started = resolve;
		});
		const executor: AtomicDocumentExecutor = {
			...store.executor,
			async get(key) {
				if (hold) {
					started?.();
					await new Promise<void>((resolve) => {
						continueRead = resolve;
					});
				}
				return store.executor.get(key);
			},
		};
		const engine = createAtomicDocumentEngine(executor);
		await engine.datasets.ensureDataset(schema);
		hold = true;
		const record = { id: "one", qty: "1" };
		const entry = {
			tenant: "tenant-a",
			key: encodeRecordKey(schema, record),
			op: "upsert" as const,
			record,
		};
		const pending = engine.records.write({
			dataset: "orders",
			mutations: [entry],
		});
		await reached;
		record.qty = "9";
		hold = false;
		continueRead?.();
		await pending;
		expect(
			await engine.records.read({
				dataset: "orders",
				tenant: "tenant-a",
				key: entry.key,
			}),
		).toEqual({ id: "one", qty: "1" });
	});
	it("refuses accessors without invoking them", async () => {
		const engine = createAtomicDocumentEngine(memory().executor);
		await engine.datasets.ensureDataset(schema);
		let invoked = false;
		const record = {
			id: "one",
			get qty() {
				invoked = true;
				return "1";
			},
		};
		await expect(
			engine.records.write({
				dataset: "orders",
				mutations: [
					{ tenant: "tenant-a", key: '["one"]', op: "upsert", record },
				],
			}),
		).rejects.toThrow();
		expect(invoked).toBe(false);
	});
	it("enforces per-application grants while the host retains dataset administration", async () => {
		const engine = createAtomicDocumentEngine(memory().executor);
		await engine.datasets.ensureDataset(schema);
		const claims: string[] = [];
		const scoped = scopeAtomicDocumentRecords(engine.records, {
			allow: ["write"],
			verify: ({ operation, keys }) => {
				claims.push(operation);
				return keys.every((item) => item.tenant === "tenant-a");
			},
		});
		const one = mutation("one", "1");
		await scoped.records.write({ dataset: "orders", mutations: [one] });
		expect(claims).toEqual(["write", "write"]);
		await expect(
			scoped.records.read({
				dataset: "orders",
				tenant: "tenant-a",
				key: one.key,
			}),
		).rejects.toBeInstanceOf(DocumentRecordAccessDenied);
		await expect(
			scoped.records.write({
				dataset: "orders",
				mutations: [{ ...one, tenant: "tenant-b" }],
			}),
		).rejects.toBeInstanceOf(DocumentRecordAccessDenied);
		expect(
			await engine.records.read({
				dataset: "orders",
				tenant: "tenant-a",
				key: one.key,
			}),
		).toEqual(one.record);
		expect(
			await engine.records.read({
				dataset: "orders",
				tenant: "tenant-b",
				key: one.key,
			}),
		).toBeUndefined();
	});
	it("reports an unknown outcome when the record scope is revoked after dispatch", async () => {
		const store = memory();
		let release: (() => void) | undefined;
		let reached: (() => void) | undefined;
		const started = new Promise<void>((resolve) => {
			reached = resolve;
		});
		const engine = createAtomicDocumentEngine({
			...store.executor,
			async transact(changes) {
				reached?.();
				await new Promise<void>((resolve) => {
					release = resolve;
				});
				await store.executor.transact(changes);
			},
		});
		await engine.datasets.ensureDataset(schema);
		const scoped = scopeAtomicDocumentRecords(engine.records, {
			allow: ["write"],
			verify: () => true,
		});
		const one = mutation("one", "1");
		const pending = scoped.records.write({
			dataset: "orders",
			mutations: [one],
		});
		await started;
		scoped.revoke();
		release?.();
		await expect(pending).rejects.toBeInstanceOf(AtomicDocumentOutcomeUnknown);
		expect(
			await engine.records.read({
				dataset: "orders",
				tenant: "tenant-a",
				key: one.key,
			}),
		).toEqual(one.record);
	});
	it("does not confuse a revoked read with a missing record", async () => {
		const engine = createAtomicDocumentEngine(memory().executor);
		await engine.datasets.ensureDataset(schema);
		const one = mutation("one", "1");
		await engine.records.write({ dataset: "orders", mutations: [one] });
		let withdraw = false;
		const scoped = scopeAtomicDocumentRecords(
			{
				...engine.records,
				async read(request) {
					const result = await engine.records.read(request);
					withdraw = true;
					return result;
				},
			},
			{ allow: ["read"], verify: () => !withdraw },
		);
		await expect(
			scoped.records.read({
				dataset: "orders",
				tenant: "tenant-a",
				key: one.key,
			}),
		).rejects.toBeInstanceOf(DocumentRecordReadUnavailable);
	});
});

describe("provider-neutral Bindle document grants", () => {
	const graph = {
		bindleName: "shop",
		applicationName: "web",
		resources: {
			web: {
				kind: "web",
				name: "web",
				declaredAllow: [],
				dependsOn: ["data", "data", "topic"],
			},
			records: {
				kind: "data",
				name: "records",
				declaredAllow: ["read"],
				dependsOn: [],
			},
			audit: {
				kind: "data",
				name: "audit",
				declaredAllow: ["write"],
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
			{ from: "web", to: "records" },
			{ from: "web", to: "audit" },
			{ from: "web", to: "events" },
		],
	};
	it("binds each named data dependency to its own verified record port", async () => {
		const records = createAtomicDocumentEngine(memory().executor);
		const audit = createAtomicDocumentEngine(memory().executor);
		await records.datasets.ensureDataset(schema);
		await audit.datasets.ensureDataset(schema);
		const current = structuredClone(graph);
		expect(compileBindleDocumentGrants(current)).toEqual([
			{ resourceName: "audit", allow: ["write"] },
			{ resourceName: "records", allow: ["read"] },
		]);
		const scope = createBindleDocumentRecordScope(
			current,
			"audit",
			audit.records,
			(claim) =>
				claim.bindleName === "shop" &&
				claim.applicationName === "web" &&
				claim.port === audit.records &&
				claim.grant.resourceName === "audit" &&
				claim.request.keys.every((key) => key.tenant === "tenant-a"),
		);
		current.resources.audit.declaredAllow[0] = "read";
		const one = mutation("one", "1");
		await scope.records.write({ dataset: "orders", mutations: [one] });
		await expect(
			scope.records.read({
				dataset: "orders",
				tenant: "tenant-a",
				key: one.key,
			}),
		).rejects.toBeInstanceOf(DocumentRecordAccessDenied);
		expect(
			await records.records.read({
				dataset: "orders",
				tenant: "tenant-a",
				key: one.key,
			}),
		).toBeUndefined();
		expect(
			await audit.records.read({
				dataset: "orders",
				tenant: "tenant-a",
				key: one.key,
			}),
		).toEqual(one.record);
		const swapped = createBindleDocumentRecordScope(
			graph,
			"audit",
			records.records,
			(claim) => claim.port === audit.records,
		);
		await expect(
			swapped.records.write({ dataset: "orders", mutations: [one] }),
		).rejects.toBeInstanceOf(DocumentRecordAccessDenied);
		expect(
			await records.records.read({
				dataset: "orders",
				tenant: "tenant-a",
				key: one.key,
			}),
		).toBeUndefined();
	});
	it("refuses missing, duplicated and unsupported data dependencies", () => {
		expect(() =>
			compileBindleDocumentGrants({ ...graph, edges: graph.edges.slice(1) }),
		).toThrow();
		expect(() =>
			compileBindleDocumentGrants({
				...graph,
				edges: [...graph.edges, { from: "web", to: "records" }],
			}),
		).toThrow();
		expect(() =>
			compileBindleDocumentGrants({
				...graph,
				resources: {
					...graph.resources,
					audit: { ...graph.resources.audit, declaredAllow: ["query"] },
				},
			}),
		).toThrow();
	});
	it("captures the same grants when application array helpers change", () => {
		const sort = Object.getOwnPropertyDescriptor(Array.prototype, "sort");
		const push = Object.getOwnPropertyDescriptor(Array.prototype, "push");
		const iterator = Object.getOwnPropertyDescriptor(
			Array.prototype,
			Symbol.iterator,
		);
		let captured: ReturnType<typeof compileBindleDocumentGrants>;
		try {
			Object.defineProperty(Array.prototype, "sort", {
				configurable: true,
				writable: true,
				value: () => [],
			});
			Object.defineProperty(Array.prototype, "push", {
				configurable: true,
				writable: true,
				value: () => 0,
			});
			Object.defineProperty(Array.prototype, Symbol.iterator, {
				configurable: true,
				writable: true,
				value: function* () {},
			});
			captured = compileBindleDocumentGrants(graph);
		} finally {
			if (sort) Object.defineProperty(Array.prototype, "sort", sort);
			if (push) Object.defineProperty(Array.prototype, "push", push);
			if (iterator)
				Object.defineProperty(Array.prototype, Symbol.iterator, iterator);
		}
		expect(captured).toEqual([
			{ resourceName: "audit", allow: ["write"] },
			{ resourceName: "records", allow: ["read"] },
		]);
	});
});
