import { CoreParseError } from "../errors.js";
import { isJsonString, type JsonValue } from "../json.js";
import {
	deepFreeze,
	nonNegativeInteger,
	positiveInteger,
} from "../parse-utils.js";
import { createPortDescriptor, type PortDescriptor } from "../ports.js";
import type { CronSchedule, IntervalCronSpec, ScheduleId } from "./clock.js";

export const SCHEDULER_PORT = "hobo:scheduler";

export const SCHEDULER_PORT_INTERFACE = "hobo:scheduler/scheduler@0.1.0";

export const SCHEDULER_PORT_DESCRIPTOR: PortDescriptor = createPortDescriptor({
	kind: "port",
	name: "scheduler",
	interface: SCHEDULER_PORT_INTERFACE,
	stability: "preview",
});

export type SchedulerDenialCode =
	| "invalid-argument"
	| "conflict"
	| "unsupported"
	| "unavailable";

export type ScheduleOutcome =
	| { readonly tag: "ok"; readonly val: CronSchedule }
	| { readonly tag: "denied"; readonly val: SchedulerDenialCode }
	| { readonly tag: "unknown"; readonly val: ScheduleId };

export interface CronExpressionSpec {
	readonly expression: string;
}

export interface CronExpressionSchedule {
	readonly scheduleId: ScheduleId;
	readonly expression: string;
	readonly nextFireAt: CronSchedule["nextFireAt"];
	readonly deduped: boolean;
}

export type CronExpressionOutcome =
	| { readonly tag: "ok"; readonly val: CronExpressionSchedule }
	| { readonly tag: "denied"; readonly val: SchedulerDenialCode }
	| { readonly tag: "unknown"; readonly val: ScheduleId };

export interface SchedulerPort {
	every(
		scheduleId: ScheduleId,
		spec: IntervalCronSpec,
	): Promise<ScheduleOutcome>;
	cron?(
		scheduleId: ScheduleId,
		spec: CronExpressionSpec,
	): Promise<CronExpressionOutcome>;
}

export class SchedulerParseError extends CoreParseError {
	constructor(
		path: string,
		expected: string,
		received: JsonValue | undefined,
		message?: string,
	) {
		super("HOBO_CORE_SCHEDULER_PARSE", path, expected, received, message);
		this.name = "SchedulerParseError";
	}
}

export function parseIntervalCronSpec(record: {
	every_ms: number;
	start_at_ms?: number;
}): IntervalCronSpec {
	return deepFreeze({
		everyMs: positiveInteger(record.every_ms, "everyMs", SchedulerParseError),
		...(record.start_at_ms !== undefined
			? {
					startAtMs: nonNegativeInteger(
						record.start_at_ms,
						"startAtMs",
						SchedulerParseError,
					),
				}
			: undefined),
	});
}

export function parseCronExpressionSpec(
	expression: string,
): CronExpressionSpec {
	if (
		!isJsonString(expression) ||
		expression.length > 128 ||
		!/^[\x21-\x7e]+(?: [\x21-\x7e]+){4}$/u.test(expression)
	)
		throw new SchedulerParseError(
			"expression",
			"a bounded five-field ASCII cron expression",
			isJsonString(expression) ? expression : undefined,
		);
	return deepFreeze({ expression });
}
