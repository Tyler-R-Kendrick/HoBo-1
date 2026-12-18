import { createHash } from "node:crypto";
import {
	type CronExpressionOutcome,
	parseCronExpressionSpec,
	parseIntervalCronSpec,
	parseIsoInstant,
	parseScheduleId,
	type ScheduleOutcome,
} from "@hobo/core";
import { type ActorCron, actor, type ScheduledFireInfo } from "rivetkit";
import { db, type RawAccess } from "rivetkit/db";
import { synchronousResult } from "./synchronous-result.js";

const schedulerBindings = new WeakMap<object, object>();
const WEEKDAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

export type RivetSchedulerBinding = ReturnType<
	typeof createRivetSchedulerActor
>;

export function isRivetSchedulerBinding(value: RivetSchedulerBinding): boolean {
	try {
		return schedulerBindings.get(value) === value.actor;
	} catch {
		return false;
	}
}

export interface RivetSchedulerContext {
	readonly name: string;
	readonly key: readonly string[];
	readonly db: RawAccess;
	readonly cron: Pick<ActorCron, "every" | "get" | "set">;
}

function supportedCron(expression: string): boolean {
	const fields = expression.split(" ");
	const field = (value: string | undefined, min: number, max: number) => {
		if (value === "*") return true;
		if (value === undefined) return false;
		const step = /^\*\/([1-9][0-9]?)$/u.exec(value);
		if (step !== null) return Number(step[1]) <= max - min + 1;
		if (!/^(0|[1-9][0-9]?)$/u.test(value)) return false;
		const number = Number(value);
		return number >= min && number <= max;
	};
	const day = Number(fields[2]);
	const month = Number(fields[3]);
	const calendarDateExists =
		!Number.isInteger(day) ||
		!Number.isInteger(month) ||
		day <= (month === 2 ? 29 : [4, 6, 9, 11].includes(month) ? 30 : 31);
	const weekday = fields[4] ?? "";
	const range =
		/^(?:([0-6])-([0-6])|(SUN|MON|TUE|WED|THU|FRI|SAT)-(SUN|MON|TUE|WED|THU|FRI|SAT))$/u.exec(
			weekday,
		);
	const ascendingRange =
		range !== null &&
		(range[1] !== undefined
			? Number(range[1]) <= Number(range[2])
			: WEEKDAYS.indexOf(range[3] ?? "") <= WEEKDAYS.indexOf(range[4] ?? ""));
	return (
		fields.length === 5 &&
		field(fields[0], 0, 59) &&
		field(fields[1], 0, 23) &&
		field(fields[2], 1, 31) &&
		field(fields[3], 1, 12) &&
		(field(fields[4], 0, 6) || WEEKDAYS.includes(weekday) || ascendingRange) &&
		(fields[2] === "*" || fields[4] === "*") &&
		calendarDateExists
	);
}

function translateNamedWeekdayRangeForRivet(expression: string): string {
	const fields = expression.split(" ");
	const range =
		/^(SUN|MON|TUE|WED|THU|FRI|SAT)-(SUN|MON|TUE|WED|THU|FRI|SAT)$/u.exec(
			fields[4] ?? "",
		);
	if (range === null) return expression;
	fields[4] = `${WEEKDAYS.indexOf(range[1] ?? "")}-${WEEKDAYS.indexOf(range[2] ?? "")}`;
	return fields.join(" ");
}
export interface RivetSchedulerOptions {
	readonly actorName: string;
	readonly semanticDigest: string;
	readonly maxSchedules: number;
	readonly maxInFlight: number;
	readonly authorize: (
		claim: Readonly<{
			actorName: string;
			actorKey: readonly string[];
			scheduleId: string;
			phase: "dispatch" | "disclose";
		}>,
	) => boolean;
	readonly verifyFire: (
		context: RivetSchedulerContext,
		scheduleId: string,
		fire: ScheduledFireInfo,
	) => boolean;
	readonly onFire: (
		context: RivetSchedulerContext,
		scheduleId: string,
		fire: ScheduledFireInfo,
	) => void | Promise<void>;
}

export function createRivetSchedulerActor(options: RivetSchedulerOptions) {
	const {
		actorName,
		semanticDigest: sourceDigest,
		maxSchedules,
		maxInFlight,
		authorize,
		verifyFire,
		onFire,
	} = options;
	if (
		!/^[A-Za-z0-9._:-]{1,128}$/u.test(actorName) ||
		!/^sha256:[0-9a-f]{64}$/u.test(sourceDigest) ||
		!Number.isSafeInteger(maxSchedules) ||
		maxSchedules < 1 ||
		maxSchedules > 1000 ||
		!Number.isSafeInteger(maxInFlight) ||
		maxInFlight < 1 ||
		maxInFlight > 128
	)
		throw new TypeError("rivet_scheduler.invalid_options");
	const semanticDigest = `sha256:${createHash("sha256")
		.update(
			JSON.stringify([
				"hobo.rivet.scheduler/v5",
				sourceDigest,
				actorName,
				maxSchedules,
				maxInFlight,
			]),
		)
		.digest("hex")}`;
	let active = 0;
	const permitted = (
		context: RivetSchedulerContext,
		scheduleId: string,
		phase: "dispatch" | "disclose",
	) => {
		try {
			return (
				context.name === actorName &&
				context.key.length > 0 &&
				context.key.length <= 16 &&
				synchronousResult(
					authorize({
						actorName,
						actorKey: [...context.key],
						scheduleId,
						phase,
					}),
				) === true
			);
		} catch {
			return false;
		}
	};
	const unknown = (
		scheduleId: string,
	): Extract<ScheduleOutcome, { tag: "unknown" }> => ({
		tag: "unknown",
		val: parseScheduleId(scheduleId),
	});
	const register = async (
		context: RivetSchedulerContext,
		input: { scheduleId: string; everyMs: number; startAtMs?: number },
	): Promise<ScheduleOutcome> => {
		let id: ReturnType<typeof parseScheduleId>;
		let interval: number;
		try {
			if (!/^[A-Za-z0-9._:-]{1,128}$/u.test(input.scheduleId))
				return { tag: "denied", val: "invalid-argument" };
			id = parseScheduleId(input.scheduleId);
			interval = parseIntervalCronSpec({
				every_ms: input.everyMs,
				...(input.startAtMs !== undefined
					? { start_at_ms: input.startAtMs }
					: undefined),
			}).everyMs;
		} catch {
			return { tag: "denied", val: "invalid-argument" };
		}
		if (input.startAtMs !== undefined || interval < 5000)
			return { tag: "denied", val: "unsupported" };
		if (!permitted(context, id, "dispatch"))
			return { tag: "denied", val: "unavailable" };
		if (active >= maxInFlight) return { tag: "denied", val: "unavailable" };
		active++;
		try {
			const reservation = await context.db.transaction(async (tx) => {
				const other = await tx.execute<{
					expression: string;
					digest: string;
					state: string;
				}>(
					"SELECT expression, digest, state FROM hobo_scheduler_cron WHERE id=?",
					id,
				);
				if (
					other.length > 1 ||
					(other.length === 1 &&
						(!supportedCron(other[0]?.expression ?? "") ||
							other[0]?.digest !== semanticDigest ||
							(other[0]?.state !== "reserved" &&
								other[0]?.state !== "attempted")))
				)
					throw new Error("invalid reservation");
				if (other.length === 1) return "conflict";
				const rows = await tx.execute<{
					interval: number;
					digest: string;
					state: string;
				}>("SELECT interval, digest, state FROM hobo_scheduler WHERE id=?", id);
				if (rows.length > 1) throw new Error("invalid reservation");
				if (rows.length === 1) {
					const prior = rows[0];
					if (
						!prior ||
						!Number.isSafeInteger(prior.interval) ||
						prior.interval < 5000 ||
						prior.digest !== semanticDigest ||
						(prior.state !== "reserved" && prior.state !== "attempted")
					)
						throw new Error("invalid reservation");
					if (prior.interval !== interval) return "conflict";
					return prior.state === "attempted" ? "existing" : "reserved";
				}
				const count = await tx.execute<{ count: number }>(
					"SELECT (SELECT count(*) FROM hobo_scheduler) + (SELECT count(*) FROM hobo_scheduler_cron) AS count",
				);
				if (
					count.length !== 1 ||
					!Number.isSafeInteger(count[0]?.count) ||
					(count[0]?.count ?? -1) < 0
				)
					throw new Error("invalid count");
				if ((count[0]?.count ?? maxSchedules) >= maxSchedules)
					return "capacity";
				await tx.execute(
					"INSERT INTO hobo_scheduler(id, interval, digest, state) VALUES(?,?,?,'reserved')",
					id,
					interval,
					semanticDigest,
				);
				return "created";
			});
			if (!permitted(context, id, "disclose")) return unknown(id);
			if (reservation === "conflict") return { tag: "denied", val: "conflict" };
			if (reservation === "capacity")
				return { tag: "denied", val: "unavailable" };
			if (reservation === "reserved") return unknown(id);
			if (!permitted(context, id, "dispatch")) return unknown(id);
			const name = `hobo:${id}`;
			let job = await context.cron.get(name);
			if (job && reservation === "created") return unknown(id);
			if (!job && reservation === "created") {
				await context.db.transaction(async (tx) => {
					const rows = await tx.execute<{
						interval: number;
						digest: string;
						state: string;
					}>(
						"SELECT interval, digest, state FROM hobo_scheduler WHERE id=?",
						id,
					);
					if (
						rows.length !== 1 ||
						rows[0]?.interval !== interval ||
						rows[0]?.digest !== semanticDigest ||
						rows[0]?.state !== "reserved" ||
						!permitted(context, id, "dispatch")
					)
						throw new Error("reservation changed");
					await tx.execute(
						"UPDATE hobo_scheduler SET state='attempted' WHERE id=? AND state='reserved'",
						id,
					);
				});
				if (!permitted(context, id, "dispatch")) return unknown(id);
				await context.cron.every({
					name,
					interval,
					action: "fire",
					args: [id, semanticDigest],
					maxHistory: 0,
				});
				job = await context.cron.get(name);
			}
			if (
				job?.kind !== "every" ||
				job.interval !== interval ||
				job.action !== "fire" ||
				job.name !== name ||
				job.args.length !== 2 ||
				job.args[0] !== id ||
				job.args[1] !== semanticDigest ||
				!Number.isSafeInteger(job.nextRunAt) ||
				job.nextRunAt < 0 ||
				!permitted(context, id, "disclose")
			)
				return unknown(id);
			return {
				tag: "ok",
				val: {
					scheduleId: id,
					everyMs: interval,
					nextFireAt: parseIsoInstant(new Date(job.nextRunAt).toISOString()),
					deduped: reservation === "existing",
				},
			};
		} catch {
			return unknown(id);
		} finally {
			active--;
		}
	};
	const registerCron = async (
		context: RivetSchedulerContext,
		input: { scheduleId: string; expression: string },
	): Promise<CronExpressionOutcome> => {
		let id: ReturnType<typeof parseScheduleId>;
		let expression: string;
		try {
			if (!/^[A-Za-z0-9._:-]{1,128}$/u.test(input.scheduleId))
				return { tag: "denied", val: "invalid-argument" };
			id = parseScheduleId(input.scheduleId);
			expression = parseCronExpressionSpec(input.expression).expression;
		} catch {
			return { tag: "denied", val: "invalid-argument" };
		}
		if (!supportedCron(expression))
			return { tag: "denied", val: "unsupported" };
		const nativeExpression = translateNamedWeekdayRangeForRivet(expression);
		if (!permitted(context, id, "dispatch") || active >= maxInFlight)
			return { tag: "denied", val: "unavailable" };
		active++;
		try {
			const reservation = await context.db.transaction(async (tx) => {
				const other = await tx.execute<{
					interval: number;
					digest: string;
					state: string;
				}>("SELECT interval, digest, state FROM hobo_scheduler WHERE id=?", id);
				if (
					other.length > 1 ||
					(other.length === 1 &&
						(!Number.isSafeInteger(other[0]?.interval) ||
							(other[0]?.interval ?? 0) < 5000 ||
							other[0]?.digest !== semanticDigest ||
							(other[0]?.state !== "reserved" &&
								other[0]?.state !== "attempted")))
				)
					throw new Error("invalid reservation");
				if (other.length === 1) return "conflict";
				const rows = await tx.execute<{
					expression: string;
					digest: string;
					state: string;
				}>(
					"SELECT expression, digest, state FROM hobo_scheduler_cron WHERE id=?",
					id,
				);
				if (rows.length > 1) throw new Error("invalid reservation");
				if (rows.length === 1) {
					const prior = rows[0];
					if (
						!prior ||
						!supportedCron(prior.expression) ||
						prior.digest !== semanticDigest ||
						(prior.state !== "reserved" && prior.state !== "attempted")
					)
						throw new Error("invalid reservation");
					if (prior.expression !== expression) return "conflict";
					return prior.state === "attempted" ? "existing" : "reserved";
				}
				const count = await tx.execute<{ count: number }>(
					"SELECT (SELECT count(*) FROM hobo_scheduler) + (SELECT count(*) FROM hobo_scheduler_cron) AS count",
				);
				if (
					count.length !== 1 ||
					!Number.isSafeInteger(count[0]?.count) ||
					(count[0]?.count ?? -1) < 0
				)
					throw new Error("invalid count");
				if ((count[0]?.count ?? maxSchedules) >= maxSchedules)
					return "capacity";
				await tx.execute(
					"INSERT INTO hobo_scheduler_cron(id, expression, digest, state) VALUES(?,?,?,'reserved')",
					id,
					expression,
					semanticDigest,
				);
				return "created";
			});
			if (!permitted(context, id, "disclose")) return unknown(id);
			if (reservation === "conflict") return { tag: "denied", val: "conflict" };
			if (reservation === "capacity")
				return { tag: "denied", val: "unavailable" };
			if (reservation === "reserved" || !permitted(context, id, "dispatch"))
				return unknown(id);
			const name = `hobo:${id}`;
			let job = await context.cron.get(name);
			if (job && reservation === "created") return unknown(id);
			if (!job && reservation === "created") {
				await context.db.transaction(async (tx) => {
					const rows = await tx.execute<{
						expression: string;
						digest: string;
						state: string;
					}>(
						"SELECT expression, digest, state FROM hobo_scheduler_cron WHERE id=?",
						id,
					);
					if (
						rows.length !== 1 ||
						rows[0]?.expression !== expression ||
						rows[0]?.digest !== semanticDigest ||
						rows[0]?.state !== "reserved" ||
						!permitted(context, id, "dispatch")
					)
						throw new Error("reservation changed");
					await tx.execute(
						"UPDATE hobo_scheduler_cron SET state='attempted' WHERE id=? AND state='reserved'",
						id,
					);
				});
				if (!permitted(context, id, "dispatch")) return unknown(id);
				await context.cron.set({
					name,
					expression: nativeExpression,
					timezone: "UTC",
					action: "fire",
					args: [id, semanticDigest],
					maxHistory: 0,
				});
				job = await context.cron.get(name);
			}
			if (
				job?.kind !== "cron" ||
				job.expression !== nativeExpression ||
				job.timezone !== "UTC" ||
				job.action !== "fire" ||
				job.name !== name ||
				job.args.length !== 2 ||
				job.args[0] !== id ||
				job.args[1] !== semanticDigest ||
				!Number.isSafeInteger(job.nextRunAt) ||
				job.nextRunAt < 0 ||
				!permitted(context, id, "disclose")
			)
				return unknown(id);
			return {
				tag: "ok",
				val: {
					scheduleId: id,
					expression,
					nextFireAt: parseIsoInstant(new Date(job.nextRunAt).toISOString()),
					deduped: reservation === "existing",
				},
			};
		} catch {
			return unknown(id);
		} finally {
			active--;
		}
	};
	const definition = actor({
		db: db({
			onMigrate: async (database) => {
				await database.execute(
					"CREATE TABLE IF NOT EXISTS hobo_scheduler(id TEXT PRIMARY KEY, interval INTEGER NOT NULL, digest TEXT NOT NULL, state TEXT NOT NULL)",
				);
				await database.execute(
					"CREATE TABLE IF NOT EXISTS hobo_scheduler_cron(id TEXT PRIMARY KEY, expression TEXT NOT NULL, digest TEXT NOT NULL, state TEXT NOT NULL)",
				);
			},
		}),
		actions: {
			cron: (context, input: { scheduleId: string; expression: string }) =>
				registerCron(context, input),
			every: (
				context,
				input: { scheduleId: string; everyMs: number; startAtMs?: number },
			) => register(context, input),
			fire: async (
				context,
				scheduleId: string,
				digest: string,
				fire: ScheduledFireInfo,
			) => {
				if (
					digest !== semanticDigest ||
					!/^[A-Za-z0-9._:-]{1,128}$/u.test(scheduleId) ||
					!fire ||
					(fire.kind !== "every" && fire.kind !== "cron") ||
					fire.name !== `hobo:${scheduleId}`
				)
					throw new Error("rivet_scheduler.fire_unverified");
				const kind = fire.kind;
				const rows = await context.db.execute<{
					digest: string;
					state: string;
				}>(
					kind === "cron"
						? "SELECT digest, state FROM hobo_scheduler_cron WHERE id=?"
						: "SELECT digest, state FROM hobo_scheduler WHERE id=?",
					scheduleId,
				);
				if (
					rows.length !== 1 ||
					rows[0]?.digest !== semanticDigest ||
					rows[0]?.state !== "attempted" ||
					fire.kind !== kind ||
					fire.name !== `hobo:${scheduleId}` ||
					synchronousResult(verifyFire(context, scheduleId, fire)) !== true
				)
					throw new Error("rivet_scheduler.fire_unverified");
				await onFire(context, scheduleId, fire);
			},
		},
	});
	const database: object = Object.getOwnPropertyDescriptor(
		definition.config,
		"db",
	)?.value;
	Object.freeze(database);
	Object.freeze(definition.config.actions);
	Object.freeze(definition.config.options);
	Object.freeze(definition.config);
	Object.freeze(definition);
	const binding = Object.freeze({
		actor: definition,
		actorName,
		semanticDigest,
		maxSchedules,
		maxInFlight,
	});
	schedulerBindings.set(binding, definition);
	return binding;
}
