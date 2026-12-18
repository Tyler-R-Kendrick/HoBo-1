import {
	type CronExpressionOutcome,
	type CronSchedule,
	type FiredTimer,
	type IntervalCronSpec,
	parseCronExpressionSpec,
	parseIntervalCronSpec,
	parseScheduleId,
	SCHEDULER_PORT,
	ScheduleConflictError,
	type ScheduleId,
	type ScheduleOutcome,
	type SchedulerPort,
	type VirtualClock,
} from "@hobo/core";
import {
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonValue,
} from "@hobo/core/json";

export type ScheduledJobHandler = (fire: FiredTimer) => void;

export interface LocalScheduler extends SchedulerPort {
	registerJob(
		scheduleId: ScheduleId,
		spec: IntervalCronSpec,
		onFire: ScheduledJobHandler,
	): CronSchedule;
	advance(deltaMs: number): readonly FiredTimer[];
	providerExports(): SchedulerProviderExports;
}

export interface SchedulerProviderExports {
	readonly [port: string]: {
		readonly every: (payload: JsonValue) => Promise<ScheduleOutcome>;
		readonly cron: (payload: JsonValue) => Promise<CronExpressionOutcome>;
	};
}

export function createLocalScheduler(clock: VirtualClock): LocalScheduler {
	const jobs = new Map<string, ScheduledJobHandler>();

	const scheduler: LocalScheduler = {
		async every(
			scheduleId: ScheduleId,
			spec: IntervalCronSpec,
		): Promise<ScheduleOutcome> {
			try {
				parseScheduleId(scheduleId);
				parseIntervalCronSpec({
					every_ms: spec.everyMs,
					...(spec.startAtMs !== undefined
						? { start_at_ms: spec.startAtMs }
						: undefined),
				});
			} catch {
				return { tag: "denied", val: "invalid-argument" };
			}
			try {
				return { tag: "ok", val: clock.cron(scheduleId, spec) };
			} catch (error) {
				if (error instanceof ScheduleConflictError)
					return { tag: "denied", val: "conflict" };
				return { tag: "unknown", val: scheduleId };
			}
		},

		registerJob(
			scheduleId: ScheduleId,
			spec: IntervalCronSpec,
			onFire: ScheduledJobHandler,
		): CronSchedule {
			const schedule = clock.cron(scheduleId, spec);
			jobs.set(schedule.scheduleId, onFire);
			return schedule;
		},

		advance(deltaMs: number): readonly FiredTimer[] {
			const fired = clock.advance(deltaMs);
			for (const fire of fired) {
				if (fire.kind !== "cron" || fire.scheduleId === undefined) {
					continue;
				}
				jobs.get(fire.scheduleId)?.(fire);
			}
			return fired;
		},

		providerExports() {
			return {
				[SCHEDULER_PORT]: {
					every: async (payload: JsonValue): Promise<ScheduleOutcome> => {
						try {
							if (!isJsonObject(payload)) {
								throw new TypeError("schedule must be an object");
							}
							const record = payload;
							const alias = (
								camel: string,
								snake: string,
							): JsonValue | undefined => {
								const first = record[camel];
								const second = record[snake];
								if (
									first !== undefined &&
									second !== undefined &&
									first !== second
								) {
									throw new TypeError(`${camel} and ${snake} disagree`);
								}
								return first !== undefined ? first : second;
							};
							const everyMs = alias("everyMs", "every_ms");
							const startAtMs = alias("startAtMs", "start_at_ms");
							const jitterMs = alias("jitterMs", "jitter_ms");
							if (!isJsonNumber(everyMs)) {
								throw new TypeError("everyMs must be a number");
							}
							if (startAtMs !== undefined && !isJsonNumber(startAtMs)) {
								throw new TypeError("startAtMs must be a number");
							}
							if (jitterMs !== undefined) {
								if (
									!isJsonNumber(jitterMs) ||
									!Number.isSafeInteger(jitterMs) ||
									jitterMs < 0
								) {
									throw new TypeError("jitterMs must be a nonnegative integer");
								}
							}
							if (!isJsonString(record.scheduleId)) {
								throw new TypeError("scheduleId must be a string");
							}
							const scheduleId = parseScheduleId(record.scheduleId);
							const spec = parseIntervalCronSpec({
								every_ms: everyMs,
								...(isJsonNumber(startAtMs)
									? { start_at_ms: startAtMs }
									: undefined),
							});
							if (jitterMs !== undefined && jitterMs !== 0)
								return { tag: "denied", val: "unsupported" };
							return scheduler.every(scheduleId, spec);
						} catch {
							return { tag: "denied", val: "invalid-argument" };
						}
					},
					cron: async (payload: JsonValue): Promise<CronExpressionOutcome> => {
						try {
							if (
								!isJsonObject(payload) ||
								!isJsonString(payload.scheduleId) ||
								!isJsonString(payload.expr)
							)
								return { tag: "denied", val: "invalid-argument" };
							parseScheduleId(payload.scheduleId);
							parseCronExpressionSpec(payload.expr);
							return { tag: "denied", val: "unsupported" };
						} catch {
							return { tag: "denied", val: "invalid-argument" };
						}
					},
				},
			};
		},
	};

	return Object.freeze(scheduler);
}
