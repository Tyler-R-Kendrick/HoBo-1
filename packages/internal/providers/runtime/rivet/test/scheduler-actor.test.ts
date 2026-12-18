import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { CronExpressionOutcome, ScheduleOutcome } from "@hobo/core";
import type { CronJobInfo, ScheduledFireInfo } from "rivetkit";
import type { RawAccess } from "rivetkit/db";
import { expect, it, vi } from "vitest";
import {
	createRivetSchedulerActor,
	type RivetSchedulerContext,
} from "../src/scheduler-actor.js";

const digest = `sha256:${"a".repeat(64)}`;
function fixture(
	options: {
		limit?: number;
		maxInFlight?: number;
		authorize?: () => boolean;
		verifyFire?: () => boolean;
	} = {},
) {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(
		"CREATE TABLE hobo_scheduler(id TEXT PRIMARY KEY, interval INTEGER NOT NULL, digest TEXT NOT NULL, state TEXT NOT NULL)",
	);
	sqlite.exec(
		"CREATE TABLE hobo_scheduler_cron(id TEXT PRIMARY KEY, expression TEXT NOT NULL, digest TEXT NOT NULL, state TEXT NOT NULL)",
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
	const jobs = new Map<string, CronJobInfo>();
	const every = vi.fn(
		async (request: {
			name: string;
			interval: number;
			action: string;
			args?: unknown[];
			maxHistory?: number;
		}) => {
			jobs.set(request.name, {
				kind: "every",
				name: request.name,
				action: request.action,
				args: request.args ?? [],
				interval: request.interval,
				maxHistory: request.maxHistory ?? 100,
				nextRunAt: 1_800_000_000_000,
			});
		},
	);
	const cron = {
		every,
		set: vi.fn(
			async (request: {
				name: string;
				expression: string;
				action: string;
				args?: unknown[];
				timezone?: string;
				maxHistory?: number;
			}) => {
				jobs.set(request.name, {
					kind: "cron",
					name: request.name,
					expression: request.expression,
					timezone: request.timezone ?? "UTC",
					action: request.action,
					args: request.args ?? [],
					maxHistory: request.maxHistory ?? 100,
					nextRunAt: 1_800_000_000_000,
				});
			},
		),
		get: async (name: string) => jobs.get(name),
	};
	const onFire = vi.fn();
	const actor = createRivetSchedulerActor({
		actorName: "scheduler",
		semanticDigest: digest,
		maxSchedules: options.limit ?? 2,
		maxInFlight: options.maxInFlight ?? 8,
		authorize: options.authorize ?? (() => true),
		verifyFire: options.verifyFire ?? (() => true),
		onFire,
	});
	const actions = actor.actor.config.actions as {
		every(
			context: RivetSchedulerContext,
			input: { scheduleId: string; everyMs: number; startAtMs?: number },
		): Promise<ScheduleOutcome>;
		cron(
			context: RivetSchedulerContext,
			input: { scheduleId: string; expression: string },
		): Promise<CronExpressionOutcome>;
		fire(
			context: RivetSchedulerContext,
			id: string,
			digest: string,
			fire: ScheduledFireInfo,
		): Promise<void>;
	};
	const context = { name: "scheduler", key: ["tenant"], db: raw, cron };
	return {
		sqlite,
		jobs,
		every,
		cron,
		actions,
		context,
		onFire,
		binding: actor,
	};
}

it("registers cron expressions in the same bounded identity space as intervals", async () => {
	const f = fixture({ limit: 2 });
	try {
		expect(
			await f.actions.cron(f.context, {
				scheduleId: "daily",
				expression: "0 3 * * *",
			}),
		).toMatchObject({
			tag: "ok",
			val: { scheduleId: "daily", expression: "0 3 * * *", deduped: false },
		});
		expect(
			await f.actions.cron(f.context, {
				scheduleId: "daily",
				expression: "0 3 * * *",
			}),
		).toMatchObject({ tag: "ok", val: { deduped: true } });
		expect(
			await f.actions.cron(f.context, {
				scheduleId: "daily",
				expression: "0 4 * * *",
			}),
		).toEqual({ tag: "denied", val: "conflict" });
		expect(
			await f.actions.every(f.context, { scheduleId: "daily", everyMs: 5000 }),
		).toEqual({ tag: "denied", val: "conflict" });
		expect(
			await f.actions.every(f.context, { scheduleId: "other", everyMs: 5000 }),
		).toMatchObject({ tag: "ok" });
		expect(
			await f.actions.cron(f.context, {
				scheduleId: "third",
				expression: "0 3 * * *",
			}),
		).toEqual({ tag: "denied", val: "unavailable" });
		expect(f.cron.set).toHaveBeenCalledTimes(1);
	} finally {
		f.sqlite.close();
	}
});

it("reconciles an uncertain cron registration without scheduling it twice", async () => {
	const f = fixture();
	try {
		const native = f.cron.set.getMockImplementation();
		if (!native) throw new Error("native cron unavailable");
		f.cron.set.mockImplementationOnce(async (input) => {
			await native(input);
			throw new Error("lost response");
		});
		expect(
			await f.actions.cron(f.context, {
				scheduleId: "daily",
				expression: "0 3 * * *",
			}),
		).toEqual({ tag: "unknown", val: "daily" });
		expect(
			await f.actions.cron(f.context, {
				scheduleId: "daily",
				expression: "0 3 * * *",
			}),
		).toMatchObject({ tag: "ok", val: { deduped: true } });
		expect(f.cron.set).toHaveBeenCalledTimes(1);
	} finally {
		f.sqlite.close();
	}
});

it("does not dispatch cron expressions outside the supported UTC subset", async () => {
	const f = fixture();
	try {
		expect(
			await f.actions.cron(f.context, {
				scheduleId: "a",
				expression: "0 0 * * MONDAY",
			}),
		).toEqual({ tag: "denied", val: "unsupported" });
		expect(f.cron.set).not.toHaveBeenCalled();
	} finally {
		f.sqlite.close();
	}
});

it("accepts bounded calendar fields and rejects ambiguous or invalid days", async () => {
	const f = fixture({ limit: 8 });
	try {
		for (const [index, expression] of [
			"0 3 1 * *",
			"0 3 31 * *",
			"0 3 * * 0",
			"0 3 * * 6",
			"0 3 29 2 *",
			"0 3 */2 * *",
			"0 3 * * */2",
		].entries()) {
			expect(
				await f.actions.cron(f.context, {
					scheduleId: `valid-${index}`,
					expression,
				}),
			).toMatchObject({ tag: "ok", val: { expression } });
		}
		for (const [index, expression] of [
			"0 3 0 * *",
			"0 3 32 * *",
			"0 3 * * 7",
			"0 3 15 * 1",
			"0 3 30 2 *",
			"0 3 31 4 *",
			"0 3 1 0 *",
			"0 3 1 13 *",
			"0 3 */32 * *",
			"0 3 * * */8",
			"0 3 */0 * *",
			"0 3 * * */0",
			"0 3 */2 * 1",
		].entries()) {
			expect(
				await f.actions.cron(f.context, {
					scheduleId: `invalid-${index}`,
					expression,
				}),
			).toEqual({ tag: "denied", val: "unsupported" });
		}
		expect(f.cron.set).toHaveBeenCalledTimes(7);
	} finally {
		f.sqlite.close();
	}
});

it("accepts every numeric UTC weekday", async () => {
	const f = fixture({ limit: 7 });
	try {
		for (let day = 0; day <= 6; day++) {
			const result = await f.actions.cron(f.context, {
				scheduleId: `weekday-${day}`,
				expression: `0 3 * * ${day}`,
			});
			expect(result.tag, `weekday ${day}`).toBe("ok");
		}
	} finally {
		f.sqlite.close();
	}
});

it("accepts canonical weekday names without accepting ambiguous day fields", async () => {
	const f = fixture({ limit: 7 });
	try {
		for (const [index, day] of [
			"SUN",
			"MON",
			"TUE",
			"WED",
			"THU",
			"FRI",
			"SAT",
		].entries()) {
			const result = await f.actions.cron(f.context, {
				scheduleId: `weekday-name-${index}`,
				expression: `0 3 * * ${day}`,
			});
			expect(result.tag, day).toBe("ok");
		}
		expect(
			await f.actions.cron(f.context, {
				scheduleId: "ambiguous-name",
				expression: "0 3 1 * MON",
			}),
		).toEqual({ tag: "denied", val: "unsupported" });
		expect(
			await f.actions.cron(f.context, {
				scheduleId: "lowercase-name",
				expression: "0 3 * * mon",
			}),
		).toEqual({ tag: "denied", val: "unsupported" });
	} finally {
		f.sqlite.close();
	}
});

it("accepts ascending weekday ranges and rejects ambiguous or reversed ranges", async () => {
	const f = fixture({ limit: 60 });
	const names = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
	try {
		for (let start = 0; start <= 6; start++) {
			for (let end = start; end <= 6; end++) {
				for (const [kind, range] of [
					["numeric", `${start}-${end}`],
					["named", `${names[start]}-${names[end]}`],
				] as const) {
					const result = await f.actions.cron(f.context, {
						scheduleId: `${kind}-${start}-${end}`,
						expression: `0 3 * * ${range}`,
					});
					expect(result.tag, range).toBe("ok");
					expect(result).toMatchObject({
						val: { expression: `0 3 * * ${range}` },
					});
					expect(f.cron.set).toHaveBeenLastCalledWith(
						expect.objectContaining({
							expression: `0 3 * * ${start}-${end}`,
						}),
					);
				}
			}
		}
		expect(
			await f.actions.cron(f.context, {
				scheduleId: "named-1-5",
				expression: "0 3 * * MON-FRI",
			}),
		).toMatchObject({
			tag: "ok",
			val: { deduped: true, expression: "0 3 * * MON-FRI" },
		});
		expect(
			await f.actions.cron(f.context, {
				scheduleId: "named-1-5",
				expression: "0 3 * * 1-5",
			}),
		).toEqual({ tag: "denied", val: "conflict" });
		const nativeJob = f.jobs.get("hobo:named-1-5");
		if (nativeJob?.kind !== "cron") throw new Error("missing cron job");
		f.jobs.set("hobo:named-1-5", { ...nativeJob, expression: "0 3 * * 0-6" });
		expect(
			await f.actions.cron(f.context, {
				scheduleId: "named-1-5",
				expression: "0 3 * * MON-FRI",
			}),
		).toEqual({ tag: "unknown", val: "named-1-5" });
		for (const [index, expression] of [
			"0 3 * * 6-0",
			"0 3 * * SAT-SUN",
			"0 3 * * 0-7",
			"0 3 * * MON-5",
			"0 3 * * 1-FRI",
			"0 3 1 * MON-FRI",
		].entries()) {
			expect(
				await f.actions.cron(f.context, {
					scheduleId: `invalid-range-${index}`,
					expression,
				}),
			).toEqual({ tag: "denied", val: "unsupported" });
		}
		expect(f.cron.set).toHaveBeenCalledTimes(56);
	} finally {
		f.sqlite.close();
	}
});

it("accepts every bounded step in either calendar field", async () => {
	const f = fixture({ limit: 40 });
	try {
		for (let step = 1; step <= 31; step++) {
			const result = await f.actions.cron(f.context, {
				scheduleId: `month-step-${step}`,
				expression: `0 3 */${step} * *`,
			});
			expect(result.tag, `day step ${step}`).toBe("ok");
		}
		for (let step = 1; step <= 7; step++) {
			const result = await f.actions.cron(f.context, {
				scheduleId: `week-step-${step}`,
				expression: `0 3 * * */${step}`,
			});
			expect(result.tag, `weekday step ${step}`).toBe("ok");
		}
	} finally {
		f.sqlite.close();
	}
});

it("matches the leap-year calendar for every numeric month and day", async () => {
	const f = fixture({ limit: 400 });
	try {
		for (let month = 1; month <= 12; month++) {
			for (let day = 1; day <= 31; day++) {
				const result = await f.actions.cron(f.context, {
					scheduleId: `date-${month}-${day}`,
					expression: `0 3 ${day} ${month} *`,
				});
				const exists =
					new Date(Date.UTC(2024, month - 1, day)).getUTCMonth() === month - 1;
				expect(result.tag, `${month}/${day}`).toBe(exists ? "ok" : "denied");
				if (!exists)
					expect(result).toEqual({ tag: "denied", val: "unsupported" });
			}
		}
	} finally {
		f.sqlite.close();
	}
});

it("does not report conflicts from malformed reservations of the other kind", async () => {
	const f = fixture();
	try {
		f.sqlite
			.prepare(
				"INSERT INTO hobo_scheduler(id, interval, digest, state) VALUES(?,?,?,?)",
			)
			.run("broken-interval", 1, f.binding.semanticDigest, "attempted");
		f.sqlite
			.prepare(
				"INSERT INTO hobo_scheduler_cron(id, expression, digest, state) VALUES(?,?,?,?)",
			)
			.run("broken-cron", "bad", f.binding.semanticDigest, "attempted");
		expect(
			await f.actions.cron(f.context, {
				scheduleId: "broken-interval",
				expression: "0 3 * * *",
			}),
		).toEqual({ tag: "unknown", val: "broken-interval" });
		expect(
			await f.actions.every(f.context, {
				scheduleId: "broken-cron",
				everyMs: 5000,
			}),
		).toEqual({ tag: "unknown", val: "broken-cron" });
		expect(f.cron.set).not.toHaveBeenCalled();
		expect(f.every).not.toHaveBeenCalled();
	} finally {
		f.sqlite.close();
	}
});

it("delivers only a registered cron fire", async () => {
	const f = fixture();
	try {
		const fire: ScheduledFireInfo = {
			kind: "cron",
			id: "fire-1",
			name: "hobo:daily",
			scheduledAt: 1000,
			firedAt: 1001,
		};
		await expect(
			f.actions.fire(f.context, "daily", f.binding.semanticDigest, fire),
		).rejects.toThrow();
		expect(
			await f.actions.cron(f.context, {
				scheduleId: "daily",
				expression: "0 3 * * *",
			}),
		).toMatchObject({ tag: "ok" });
		await f.actions.fire(f.context, "daily", f.binding.semanticDigest, fire);
		expect(f.onFire).toHaveBeenCalledWith(f.context, "daily", fire);
		await expect(
			f.actions.fire(f.context, "daily", f.binding.semanticDigest, {
				...fire,
				kind: "every",
			}),
		).rejects.toThrow();
	} finally {
		f.sqlite.close();
	}
});

it("registers native intervals, deduplicates, and rejects conflicting or excessive requests", async () => {
	const f = fixture({ limit: 1 });
	try {
		expect(
			await f.actions.every(f.context, { scheduleId: "daily", everyMs: 5000 }),
		).toMatchObject({
			tag: "ok",
			val: { scheduleId: "daily", everyMs: 5000, deduped: false },
		});
		expect(
			await f.actions.every(f.context, { scheduleId: "daily", everyMs: 5000 }),
		).toMatchObject({ tag: "ok", val: { deduped: true } });
		expect(
			await f.actions.every(f.context, { scheduleId: "daily", everyMs: 6000 }),
		).toEqual({ tag: "denied", val: "conflict" });
		expect(
			await f.actions.every(f.context, { scheduleId: "other", everyMs: 5000 }),
		).toEqual({ tag: "denied", val: "unavailable" });
		expect(
			await f.actions.every(f.context, { scheduleId: "short", everyMs: 4999 }),
		).toEqual({ tag: "denied", val: "unsupported" });
		expect(
			await f.actions.every(f.context, {
				scheduleId: "start",
				everyMs: 5000,
				startAtMs: 10,
			}),
		).toEqual({ tag: "denied", val: "unsupported" });
		expect(f.every).toHaveBeenCalledTimes(1);
	} finally {
		f.sqlite.close();
	}
});

it("binds scheduler limits into its semantic digest", () => {
	const first = fixture({ limit: 1 });
	const second = fixture({ limit: 2 });
	try {
		expect(first.binding.semanticDigest).not.toBe(
			second.binding.semanticDigest,
		);
	} finally {
		first.sqlite.close();
		second.sqlite.close();
	}
});

it("reconciles a lost response only if the native job is visible", async () => {
	const f = fixture();
	try {
		const native = f.every.getMockImplementation();
		if (!native) throw new Error("native scheduler unavailable");
		f.every.mockImplementationOnce(async (input) => {
			await native(input);
			throw new Error("lost response");
		});
		expect(
			await f.actions.every(f.context, { scheduleId: "a", everyMs: 5000 }),
		).toMatchObject({ tag: "unknown", val: "a" });
		expect(
			await f.actions.every(f.context, { scheduleId: "a", everyMs: 5000 }),
		).toMatchObject({ tag: "ok", val: { deduped: true } });
		expect(f.every).toHaveBeenCalledTimes(1);
	} finally {
		f.sqlite.close();
	}
});

it("does not retry a reservation whose dispatch outcome is uncertain", async () => {
	const f = fixture();
	try {
		f.every.mockRejectedValueOnce(new Error("lost response"));
		expect(
			await f.actions.every(f.context, { scheduleId: "a", everyMs: 5000 }),
		).toMatchObject({ tag: "unknown", val: "a" });
		expect(
			await f.actions.every(f.context, { scheduleId: "a", everyMs: 5000 }),
		).toMatchObject({ tag: "unknown", val: "a" });
		expect(f.every).toHaveBeenCalledTimes(1);
	} finally {
		f.sqlite.close();
	}
});

it("does not claim an existing native job that lacks its durable reservation", async () => {
	const f = fixture();
	try {
		f.jobs.set("hobo:a", {
			kind: "every",
			name: "hobo:a",
			interval: 5000,
			action: "fire",
			args: ["a", f.binding.semanticDigest],
			maxHistory: 0,
			nextRunAt: 1_800_000_000_000,
		});
		expect(
			await f.actions.every(f.context, { scheduleId: "a", everyMs: 5000 }),
		).toMatchObject({ tag: "unknown", val: "a" });
		expect(
			await f.actions.every(f.context, { scheduleId: "a", everyMs: 5000 }),
		).toMatchObject({ tag: "unknown", val: "a" });
		expect(f.every).not.toHaveBeenCalled();
	} finally {
		f.sqlite.close();
	}
});

it("does not report success after authority changes during native registration", async () => {
	let allowed = true;
	const f = fixture({ authorize: () => allowed });
	try {
		const native = f.every.getMockImplementation();
		if (!native) throw new Error("native scheduler unavailable");
		f.every.mockImplementationOnce(async (input) => {
			await native(input);
			allowed = false;
		});
		expect(
			await f.actions.every(f.context, { scheduleId: "a", everyMs: 5000 }),
		).toMatchObject({ tag: "unknown", val: "a" });
	} finally {
		f.sqlite.close();
	}
});

it("bounds concurrent registration work until the native call settles", async () => {
	const f = fixture({ maxInFlight: 1 });
	try {
		let release = () => {};
		let entered = () => {};
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const pending = new Promise<void>((resolve) => {
			release = resolve;
		});
		const native = f.every.getMockImplementation();
		if (!native) throw new Error("native scheduler unavailable");
		f.every.mockImplementationOnce(async (input) => {
			entered();
			await pending;
			await native(input);
		});
		const first = f.actions.every(f.context, {
			scheduleId: "a",
			everyMs: 5000,
		});
		await started;
		expect(
			await f.actions.every(f.context, { scheduleId: "b", everyMs: 5000 }),
		).toEqual({ tag: "denied", val: "unavailable" });
		release();
		expect(await first).toMatchObject({ tag: "ok" });
	} finally {
		f.sqlite.close();
	}
});

it("delivers verified native timer events to application logic", async () => {
	const f = fixture();
	try {
		expect(
			await f.actions.every(f.context, { scheduleId: "a", everyMs: 5000 }),
		).toMatchObject({ tag: "ok" });
		const fire: ScheduledFireInfo = {
			kind: "every",
			id: "fire-1",
			name: "hobo:a",
			scheduledAt: 1000,
			firedAt: 1001,
		};
		await f.actions.fire(f.context, "a", f.binding.semanticDigest, fire);
		expect(f.onFire).toHaveBeenCalledWith(f.context, "a", fire);
		await expect(
			f.actions.fire(f.context, "a", f.binding.semanticDigest, {
				...fire,
				name: "hobo:other",
			}),
		).rejects.toThrow();
	} finally {
		f.sqlite.close();
	}
});

it("rejects asynchronous fire verification", async () => {
	const f = fixture({
		verifyFire: vi.fn().mockRejectedValue(new Error("unavailable")),
	});
	try {
		expect(
			await f.actions.every(f.context, { scheduleId: "a", everyMs: 5000 }),
		).toMatchObject({ tag: "ok" });
		const fire: ScheduledFireInfo = {
			kind: "every",
			id: "fire-1",
			name: "hobo:a",
			scheduledAt: 1000,
			firedAt: 1001,
		};
		await expect(
			f.actions.fire(f.context, "a", f.binding.semanticDigest, fire),
		).rejects.toThrow();
		expect(f.onFire).not.toHaveBeenCalled();
	} finally {
		f.sqlite.close();
	}
});

it("does not disclose a cron reservation after authorization is revoked", async () => {
	let checks = 0;
	const f = fixture({ authorize: () => ++checks === 1 });
	try {
		expect(
			await f.actions.cron(f.context, {
				scheduleId: "daily",
				expression: "0 3 * * *",
			}),
		).toEqual({ tag: "unknown", val: "daily" });
		expect(f.cron.set).not.toHaveBeenCalled();
		expect(
			f.sqlite
				.prepare("SELECT state FROM hobo_scheduler_cron WHERE id = ?")
				.get("daily"),
		).toMatchObject({ state: "reserved" });
	} finally {
		f.sqlite.close();
	}
});
