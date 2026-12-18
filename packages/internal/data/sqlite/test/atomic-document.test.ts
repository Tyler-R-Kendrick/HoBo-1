import { DatabaseSync } from "node:sqlite";
import {
	AtomicDocumentOutcomeUnknown,
	createAtomicDocumentEngine,
	runEngineConformance,
} from "@hobo/data-core";
import { describe, expect, it } from "vitest";
import {
	createSqliteDocumentExecutor,
	initializeSqliteDocumentDatabase,
	type SqliteDocumentDatabase,
	SqliteDocumentExecutorError,
} from "../src/atomic-document.js";

function databaseFixture() {
	const database = new DatabaseSync(":memory:");
	let failAt: string | undefined;
	let loseReply = false;
	const driver: SqliteDocumentDatabase = {
		async execute(query, ...parameters) {
			if (failAt && query.startsWith(failAt))
				throw new Error("injected statement failure");
			return database.prepare(query).all(...parameters);
		},
		async transaction(operation) {
			database.exec("BEGIN IMMEDIATE");
			try {
				const value = await operation(this);
				database.exec("COMMIT");
				if (loseReply) throw new Error("response lost after commit");
				return value;
			} catch (error) {
				if (database.isTransaction) database.exec("ROLLBACK");
				throw error;
			}
		},
	};
	return {
		database,
		driver,
		failAt: (value: string | undefined) => {
			failAt = value;
		},
		loseReply: (value: boolean) => {
			loseReply = value;
		},
	};
}

describe("SQLite atomic document executor", () => {
	it("does not dispatch after an authority exhausts the deadline, and reports a late write as unknown", async () => {
		const fixture = databaseFixture();
		await initializeSqliteDocumentDatabase(fixture.driver);
		const pause = new Int32Array(new SharedArrayBuffer(4));
		let slowPhase: "dispatch" | "disclose" | "none" = "dispatch";
		let stallBeforeWork = false;
		const phases: string[] = [];
		try {
			const executor = createSqliteDocumentExecutor({
				database: fixture.driver,
				maxInFlight: 1,
				timeoutMs: 100,
				authorize: ({ phase }) => {
					phases.push(phase);
					if (phase === slowPhase) Atomics.wait(pause, 0, 0, 150);
					if (phase === "dispatch" && stallBeforeWork)
						queueMicrotask(() => Atomics.wait(pause, 0, 0, 150));
					return true;
				},
			});
			const visible = createSqliteDocumentExecutor({
				database: fixture.driver,
				maxInFlight: 1,
				timeoutMs: 1000,
				authorize: () => true,
			});
			await expect(
				executor.insertIfAbsent("before", "value"),
			).rejects.toMatchObject({
				code: "unavailable",
			});
			expect(phases).toEqual(["dispatch"]);
			expect(await visible.get("before")).toBeUndefined();
			slowPhase = "disclose";
			await expect(
				executor.insertIfAbsent("after", "value"),
			).rejects.toBeInstanceOf(AtomicDocumentOutcomeUnknown);
			expect(phases).toEqual(["dispatch", "dispatch", "disclose"]);
			expect(await visible.get("after")).toBe("value");
			slowPhase = "none";
			stallBeforeWork = true;
			await expect(
				executor.insertIfAbsent("queued", "value"),
			).rejects.toMatchObject({ code: "unavailable" });
			expect(await visible.get("queued")).toBeUndefined();
		} finally {
			fixture.database.close();
		}
	});

	it("passes the canonical data-engine conformance suite", async () => {
		const fixture = databaseFixture();
		await initializeSqliteDocumentDatabase(fixture.driver);
		try {
			const executor = createSqliteDocumentExecutor({
				database: fixture.driver,
				maxInFlight: 2,
				timeoutMs: 1000,
				authorize: () => true,
			});
			const report = await runEngineConformance({
				engine: { create: () => createAtomicDocumentEngine(executor) },
				now: "2026-12-02T00:00:00.000Z",
			});
			expect(report.outcome).toBe("pass");
		} finally {
			fixture.database.close();
		}
	});
	it("atomically rolls back a failed batch and exposes a committed lost reply as unknown", async () => {
		const fixture = databaseFixture();
		await initializeSqliteDocumentDatabase(fixture.driver);
		try {
			const executor = createSqliteDocumentExecutor({
				database: fixture.driver,
				maxInFlight: 2,
				timeoutMs: 1000,
				authorize: () => true,
			});
			expect(await executor.insertIfAbsent("old", "before")).toBe(true);
			expect(await executor.insertIfAbsent("old", "other")).toBe(false);
			fixture.failAt("DELETE");
			await expect(
				executor.transact([
					{ key: "new", value: "written" },
					{ key: "old", value: undefined },
				]),
			).rejects.toBeInstanceOf(AtomicDocumentOutcomeUnknown);
			fixture.failAt(undefined);
			expect(await executor.get("new")).toBeUndefined();
			expect(await executor.get("old")).toBe("before");
			fixture.loseReply(true);
			await expect(
				executor.transact([
					{ key: "new", value: "written" },
					{ key: "old", value: undefined },
				]),
			).rejects.toBeInstanceOf(AtomicDocumentOutcomeUnknown);
			fixture.loseReply(false);
			expect(await executor.get("new")).toBe("written");
			expect(await executor.get("old")).toBeUndefined();
		} finally {
			fixture.database.close();
		}
	});
	it("checks authorization before dispatch and before disclosing results", async () => {
		const fixture = databaseFixture();
		await initializeSqliteDocumentDatabase(fixture.driver);
		let allowed = true;
		try {
			const executor = createSqliteDocumentExecutor({
				database: fixture.driver,
				maxInFlight: 1,
				timeoutMs: 1000,
				authorize: ({ phase }) => allowed && phase !== "disclose",
			});
			await expect(
				executor.insertIfAbsent("record", "value"),
			).rejects.toBeInstanceOf(AtomicDocumentOutcomeUnknown);
			const visible = createSqliteDocumentExecutor({
				database: fixture.driver,
				maxInFlight: 1,
				timeoutMs: 1000,
				authorize: () => true,
			});
			expect(await visible.get("record")).toBe("value");
			await expect(executor.get("record")).rejects.toMatchObject({
				code: "denied",
			});
			allowed = false;
			await expect(
				executor.insertIfAbsent("other", "value"),
			).rejects.toMatchObject({ code: "denied" });
			expect(await visible.get("other")).toBeUndefined();
		} finally {
			fixture.database.close();
		}
	});
	it("denies and observes an asynchronous authorization result", async () => {
		const fixture = databaseFixture();
		await initializeSqliteDocumentDatabase(fixture.driver);
		try {
			const decision = Object.create(null);
			decision.value = Promise.reject(new Error("failed authorization"));
			const executor = createSqliteDocumentExecutor({
				database: fixture.driver,
				maxInFlight: 1,
				timeoutMs: 1000,
				authorize: () => decision.value,
			});
			await expect(executor.get("record")).rejects.toMatchObject({
				code: "denied",
			});
		} finally {
			fixture.database.close();
		}
	});
	it("retains capacity for an unresolved asynchronous authority at dispatch and disclosure", async () => {
		const fixture = databaseFixture();
		await initializeSqliteDocumentDatabase(fixture.driver);
		let settle: () => void = () => {};
		const decision = Object.create(null);
		decision.value = new Promise<boolean>((resolve) => {
			settle = () => resolve(true);
		});
		let asyncPhase: "dispatch" | "disclose" = "dispatch";
		try {
			const executor = createSqliteDocumentExecutor({
				database: fixture.driver,
				maxInFlight: 1,
				timeoutMs: 1000,
				authorize: ({ phase }) =>
					phase === asyncPhase ? decision.value : true,
			});
			await expect(executor.get("record")).rejects.toMatchObject({
				code: "denied",
			});
			await expect(executor.get("record")).rejects.toMatchObject({
				code: "capacity",
			});
			settle();
			await Promise.resolve();
			asyncPhase = "disclose";
			decision.value = new Promise<boolean>((resolve) => {
				settle = () => resolve(true);
			});
			await expect(
				executor.insertIfAbsent("record", "value"),
			).rejects.toBeInstanceOf(AtomicDocumentOutcomeUnknown);
			await expect(executor.get("record")).rejects.toMatchObject({
				code: "capacity",
			});
			settle();
			await Promise.resolve();
			decision.value = true;
			expect(await executor.get("record")).toBe("value");
		} finally {
			settle();
			fixture.database.close();
		}
	});
	it("reserves capacity before invoking a reentrant authority", async () => {
		const fixture = databaseFixture();
		await initializeSqliteDocumentDatabase(fixture.driver);
		let nested: Promise<string | undefined> | undefined;
		let executor: ReturnType<typeof createSqliteDocumentExecutor>;
		try {
			executor = createSqliteDocumentExecutor({
				database: fixture.driver,
				maxInFlight: 1,
				timeoutMs: 1000,
				authorize: ({ phase }) => {
					if (phase === "dispatch") nested = executor.get("nested");
					return true;
				},
			});
			expect(await executor.get("outer")).toBeUndefined();
			await expect(nested).rejects.toMatchObject({ code: "capacity" });
		} finally {
			fixture.database.close();
		}
	});
	it("retains its capacity slot while a timed-out mutation is still running", async () => {
		const fixture = databaseFixture();
		await initializeSqliteDocumentDatabase(fixture.driver);
		let release: (() => void) | undefined;
		const barrier = new Promise<void>((resolve) => {
			release = resolve;
		});
		let started: (() => void) | undefined;
		const running = new Promise<void>((resolve) => {
			started = resolve;
		});
		const delayed: SqliteDocumentDatabase = {
			execute: fixture.driver.execute.bind(fixture.driver),
			async transaction(operation) {
				started?.();
				await barrier;
				return fixture.driver.transaction(operation);
			},
		};
		try {
			const executor = createSqliteDocumentExecutor({
				database: delayed,
				maxInFlight: 1,
				timeoutMs: 20,
				authorize: () => true,
			});
			const pending = executor.transact([{ key: "late", value: "committed" }]);
			await running;
			await expect(pending).rejects.toBeInstanceOf(
				AtomicDocumentOutcomeUnknown,
			);
			await expect(executor.get("late")).rejects.toBeInstanceOf(
				SqliteDocumentExecutorError,
			);
			release?.();
			await viWait(() => executor.get("late"));
		} finally {
			release?.();
			fixture.database.close();
		}
	});
});

async function viWait(read: () => Promise<string | undefined>) {
	for (let attempt = 0; attempt < 50; attempt++) {
		try {
			if ((await read()) === "committed") return;
		} catch (error) {
			if (
				!(error instanceof SqliteDocumentExecutorError) ||
				error.code !== "capacity"
			)
				throw error;
		}
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error("late transaction did not settle");
}
