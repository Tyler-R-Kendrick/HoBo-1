import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { JobSubmitOutcome } from "@hobo/core/job";
import type { ScheduledFireInfo } from "rivetkit";
import type { RawAccess } from "rivetkit/db";
import { expect, it, vi } from "vitest";
import { createRivetJobActor, type RivetJobContext } from "../src/job-actor.js";

const attemptId = "attempt_1234567890123456";
function fixture(
	options: {
		maxAttempts?: number;
		authorize?: () => boolean;
		verifyRun?: () => boolean;
	} = {},
) {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(
		"CREATE TABLE hobo_jobs(id TEXT PRIMARY KEY, hash TEXT NOT NULL, digest TEXT NOT NULL, receipt TEXT)",
	);
	let tail = Promise.resolve();
	const execute = async (query: string, ...args: SQLInputValue[]) =>
		sqlite.prepare(query).all(...args);
	const raw = {
		execute,
		async transaction<T>(run: (tx: RawAccess) => Promise<T>) {
			const previous = tail;
			let release = () => {};
			tail = new Promise<void>((resolve) => {
				release = resolve;
			});
			await previous;
			sqlite.exec("BEGIN IMMEDIATE");
			try {
				const value = await run(raw as RawAccess);
				sqlite.exec("COMMIT");
				return value;
			} catch (error) {
				sqlite.exec("ROLLBACK");
				throw error;
			} finally {
				release();
			}
		},
	} as RawAccess;
	const after = vi.fn(async () => "native-receipt-1");
	const run = vi.fn();
	const binding = createRivetJobActor({
		actorName: "jobs",
		semanticDigest: `sha256:${"a".repeat(64)}`,
		maxAttempts: options.maxAttempts ?? 2,
		maxInFlight: 4,
		authorize: options.authorize ?? (() => true),
		verifyRun: options.verifyRun ?? (() => true),
		run,
	});
	const actions = binding.actor.config.actions as {
		submit(
			context: RivetJobContext,
			input: { attemptId: string; payload: Uint8Array },
		): Promise<JobSubmitOutcome>;
		run(
			context: RivetJobContext,
			id: string,
			payload: Uint8Array,
			digest: string,
			fire: ScheduledFireInfo,
		): Promise<void>;
	};
	const context = {
		name: "jobs",
		key: ["tenant"],
		db: raw,
		schedule: { after },
	};
	return { sqlite, after, actions, context, binding, run };
}
it("accepts a job once, replays its receipt, and rejects conflicts and capacity", async () => {
	const f = fixture({ maxAttempts: 1 });
	try {
		const input = { attemptId, payload: new Uint8Array([0, 1, 255]) };
		expect(await f.actions.submit(f.context, input)).toEqual({
			status: "accepted",
			attemptId,
			receipt: "native-receipt-1",
		});
		expect(await f.actions.submit(f.context, input)).toEqual({
			status: "accepted",
			attemptId,
			receipt: "native-receipt-1",
		});
		expect(
			await f.actions.submit(f.context, {
				...input,
				payload: new Uint8Array([4]),
			}),
		).toEqual({ status: "rejected", code: "invalid-argument" });
		expect(
			await f.actions.submit(f.context, {
				...input,
				attemptId: "different_123456789012",
			}),
		).toEqual({ status: "rejected", code: "capacity" });
		expect(f.after).toHaveBeenCalledTimes(1);
	} finally {
		f.sqlite.close();
	}
});
it("preserves uncertainty after a lost native submission response", async () => {
	const f = fixture();
	try {
		f.after.mockRejectedValueOnce(new Error("response lost"));
		const input = { attemptId, payload: new Uint8Array([9]) };
		expect(await f.actions.submit(f.context, input)).toEqual({
			status: "unknown",
			attemptId,
		});
		expect(await f.actions.submit(f.context, input)).toEqual({
			status: "unknown",
			attemptId,
		});
		expect(f.after).toHaveBeenCalledTimes(1);
	} finally {
		f.sqlite.close();
	}
});
it("validates the persisted payload before invoking application logic", async () => {
	const f = fixture();
	try {
		const payload = new Uint8Array([5]);
		await f.actions.submit(f.context, { attemptId, payload });
		const fire: ScheduledFireInfo = {
			kind: "at",
			id: "native-receipt-1",
			scheduledAt: 1000,
			firedAt: 1001,
		};
		await f.actions.run(
			f.context,
			attemptId,
			payload,
			f.binding.semanticDigest,
			fire,
		);
		expect(f.run).toHaveBeenCalledOnce();
		await expect(
			f.actions.run(
				f.context,
				attemptId,
				new Uint8Array([6]),
				f.binding.semanticDigest,
				fire,
			),
		).rejects.toThrow();
	} finally {
		f.sqlite.close();
	}
});
it("denies invalid requests and unauthorized calls before dispatch", async () => {
	const f = fixture({ authorize: () => false });
	try {
		expect(
			await f.actions.submit(f.context, {
				attemptId: "bad",
				payload: new Uint8Array(),
			}),
		).toEqual({ status: "rejected", code: "invalid-argument" });
		expect(
			await f.actions.submit(f.context, {
				attemptId,
				payload: new Uint8Array(),
			}),
		).toEqual({ status: "rejected", code: "unauthorized" });
		expect(f.after).not.toHaveBeenCalled();
	} finally {
		f.sqlite.close();
	}
});

it("rejects asynchronous job verification", async () => {
	const f = fixture({
		verifyRun: vi.fn().mockRejectedValue(new Error("unavailable")),
	});
	try {
		const payload = new Uint8Array([5]);
		await f.actions.submit(f.context, { attemptId, payload });
		const fire: ScheduledFireInfo = {
			kind: "at",
			id: "native-receipt-1",
			scheduledAt: 1000,
			firedAt: 1001,
		};
		await expect(
			f.actions.run(
				f.context,
				attemptId,
				payload,
				f.binding.semanticDigest,
				fire,
			),
		).rejects.toThrow();
		expect(f.run).not.toHaveBeenCalled();
	} finally {
		f.sqlite.close();
	}
});

it("recovers a lost receipt only from the verified native delivery", async () => {
	const f = fixture();
	try {
		f.after.mockRejectedValueOnce(new Error("response lost"));
		const payload = new Uint8Array([9]);
		const input = { attemptId, payload };
		expect(await f.actions.submit(f.context, input)).toEqual({
			status: "unknown",
			attemptId,
		});
		const fire: ScheduledFireInfo = {
			kind: "at",
			id: "native-receipt-1",
			scheduledAt: 1,
			firedAt: 2,
		};
		await f.actions.run(
			f.context,
			attemptId,
			payload,
			f.binding.semanticDigest,
			fire,
		);
		expect(await f.actions.submit(f.context, input)).toEqual({
			status: "accepted",
			attemptId,
			receipt: fire.id,
		});
		await expect(
			f.actions.run(f.context, attemptId, payload, f.binding.semanticDigest, {
				...fire,
				id: "other",
			}),
		).rejects.toThrow();
		expect(f.run).toHaveBeenCalledOnce();
		expect(f.after).toHaveBeenCalledOnce();
	} finally {
		f.sqlite.close();
	}
});
it("accepts a native delivery that races the submission response", async () => {
	const f = fixture();
	try {
		const payload = new Uint8Array([4]);
		const fire: ScheduledFireInfo = {
			kind: "at",
			id: "native-receipt-1",
			scheduledAt: 1,
			firedAt: 2,
		};
		f.after.mockImplementationOnce(async () => {
			await f.actions.run(
				f.context,
				attemptId,
				payload,
				f.binding.semanticDigest,
				fire,
			);
			return fire.id;
		});
		expect(await f.actions.submit(f.context, { attemptId, payload })).toEqual({
			status: "accepted",
			attemptId,
			receipt: fire.id,
		});
		expect(f.run).toHaveBeenCalledOnce();
	} finally {
		f.sqlite.close();
	}
});
it("does not report success when native delivery and response disagree", async () => {
	const f = fixture();
	try {
		const payload = new Uint8Array([4]);
		const fire: ScheduledFireInfo = {
			kind: "at",
			id: "delivery-1",
			scheduledAt: 1,
			firedAt: 2,
		};
		f.after.mockImplementationOnce(async () => {
			await f.actions.run(
				f.context,
				attemptId,
				payload,
				f.binding.semanticDigest,
				fire,
			);
			return "response-2";
		});
		expect(await f.actions.submit(f.context, { attemptId, payload })).toEqual({
			status: "unknown",
			attemptId,
		});
		expect(await f.actions.submit(f.context, { attemptId, payload })).toEqual({
			status: "accepted",
			attemptId,
			receipt: "delivery-1",
		});
		expect(f.after).toHaveBeenCalledOnce();
	} finally {
		f.sqlite.close();
	}
});
