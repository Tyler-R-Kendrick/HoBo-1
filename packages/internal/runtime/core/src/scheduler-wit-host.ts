/* oxlint-disable anti-slop/no-runtime-typeof */
import {
	type CronExpressionOutcome,
	parseCronExpressionSpec,
	parseIntervalCronSpec,
	parseIsoInstant,
	parseScheduleId,
	type ScheduleOutcome,
	type SchedulerPort,
} from "@hobo/core";
import {
	SCHEDULER_WIT_ALIAS,
	SCHEDULER_WIT_INTERFACE,
	type SchedulerAsyncComponent,
	type SchedulerWitHost,
} from "@hobo/runtime-wit/host/scheduler";
import type * as Wit from "@hobo/runtime-wit/scheduler";
import {
	type AsyncComponentLifecycle,
	type AsyncComponentStart,
	registerAsyncComponentHost,
	revokeAsyncComponentHost,
	startAsyncComponent,
} from "./bindle-async-component.js";
import { isJsonBigInt } from "./json.js";
import { synchronousResult } from "./synchronous-result.js";
import { createTimedOperationBoundary } from "./timed-operation-boundary.js";

export {
	SCHEDULER_WIT_ALIAS,
	SCHEDULER_WIT_INTERFACE,
	type SchedulerAsyncComponent,
	type SchedulerAsyncImports,
	type SchedulerWitHost,
} from "@hobo/runtime-wit/host/scheduler";

export function instantiateSchedulerAsync<T>(
	host: SchedulerWitHost,
	options: {
		readonly component: SchedulerAsyncComponent<T>;
		readonly verify: (
			component: SchedulerAsyncComponent<T>,
			host: SchedulerWitHost,
		) => boolean;
		readonly timeoutMs?: number;
	},
): Promise<AsyncComponentStart<T>> {
	return startAsyncComponent(host, options, {
		interfaceName: SCHEDULER_WIT_INTERFACE,
		alias: SCHEDULER_WIT_ALIAS,
		errorPrefix: "scheduler",
	});
}

export function createSchedulerWitHost(
	port: SchedulerPort,
	options: Readonly<{
		maxInFlight: number;
		timeoutMs: number;
		verify: (scheduleId: string) => boolean;
	}>,
): SchedulerWitHost {
	const { maxInFlight, timeoutMs, verify } = options;
	const every = port.every;
	const invoke = every.bind(port);
	const cron = port.cron;
	const invokeCron = cron?.bind(port);
	if (
		!Number.isSafeInteger(maxInFlight) ||
		maxInFlight < 1 ||
		maxInFlight > 128 ||
		!Number.isSafeInteger(timeoutMs) ||
		timeoutMs < 1 ||
		timeoutMs > 60_000
	) {
		throw new RangeError("invalid scheduler host limits");
	}
	const boundary = createTimedOperationBoundary(maxInFlight, timeoutMs);
	let revoked = false;
	let quarantined = false;
	const lifecycle: AsyncComponentLifecycle = {
		available: () => !revoked && !quarantined,
		occupied: boundary.occupied,
		fail: () => {
			revoked = true;
		},
		starting: false,
		unresolved: false,
		deadline: 0,
	};
	const permitted = (id: string): boolean => {
		try {
			if (
				revoked ||
				quarantined ||
				(lifecycle.starting && performance.now() >= lifecycle.deadline) ||
				port.every !== every
			)
				return false;
			const decision: unknown = synchronousResult(verify(id));
			if (
				(typeof decision === "object" && decision !== null) ||
				typeof decision === "function"
			)
				quarantined = true;
			return decision === true && port.every === every;
		} catch {
			return false;
		}
	};
	const unknown = (id: string): Wit.ScheduleOutcome => ({
		tag: "unknown",
		val: id,
	});
	const cronAllowed = (id: string): boolean => {
		try {
			return permitted(id) && port.cron === cron;
		} catch {
			return false;
		}
	};
	const unknownCron = (id: string): Wit.CronOutcome => ({
		tag: "unknown",
		val: id,
	});
	const translateCron = (
		id: string,
		expression: string,
		outcome: CronExpressionOutcome,
	): Wit.CronOutcome => {
		try {
			if (!cronAllowed(id)) return unknownCron(id);
			if (outcome.tag === "denied") {
				if (
					[
						"invalid-argument",
						"conflict",
						"unsupported",
						"unavailable",
					].includes(outcome.val)
				)
					return outcome;
				return unknownCron(id);
			}
			if (outcome.tag !== "ok") return unknownCron(id);
			const schedule = outcome.val;
			if (
				schedule.scheduleId !== id ||
				schedule.expression !== expression ||
				(schedule.deduped !== true && schedule.deduped !== false)
			)
				return unknownCron(id);
			return {
				tag: "ok",
				val: {
					scheduleId: id,
					expr: expression,
					nextFireAt: parseIsoInstant(schedule.nextFireAt),
					deduped: schedule.deduped,
				},
			};
		} catch {
			return unknownCron(id);
		}
	};
	const translate = (
		id: string,
		everyMs: number,
		outcome: ScheduleOutcome,
	): Wit.ScheduleOutcome => {
		try {
			if (!permitted(id)) return unknown(id);
			if (outcome.tag === "denied") {
				if (
					[
						"invalid-argument",
						"conflict",
						"unsupported",
						"unavailable",
					].includes(outcome.val)
				)
					return outcome;
				return unknown(id);
			}
			if (outcome.tag !== "ok") return unknown(id);
			const schedule = outcome.val;
			if (
				schedule.scheduleId !== id ||
				schedule.everyMs !== everyMs ||
				(schedule.deduped !== true && schedule.deduped !== false)
			)
				return unknown(id);
			parseIsoInstant(schedule.nextFireAt);
			return {
				tag: "ok",
				val: {
					scheduleId: id,
					everyMs: BigInt(everyMs),
					nextFireAt: schedule.nextFireAt,
					deduped: schedule.deduped,
				},
			};
		} catch {
			return unknown(id);
		}
	};
	const host: SchedulerWitHost = Object.freeze({
		async every(request: Wit.EveryRequest): Promise<Wit.ScheduleOutcome> {
			let id: ReturnType<typeof parseScheduleId>;
			let spec: ReturnType<typeof parseIntervalCronSpec>;
			try {
				if (
					!isJsonBigInt(request.everyMs) ||
					(request.startAtMs !== undefined &&
						!isJsonBigInt(request.startAtMs)) ||
					(request.jitterMs !== undefined && !isJsonBigInt(request.jitterMs)) ||
					request.scheduleId.length > 256 ||
					request.everyMs > BigInt(Number.MAX_SAFE_INTEGER) ||
					(request.startAtMs !== undefined &&
						request.startAtMs > BigInt(Number.MAX_SAFE_INTEGER)) ||
					(request.jitterMs !== undefined &&
						request.jitterMs > BigInt(Number.MAX_SAFE_INTEGER)) ||
					request.everyMs < 0n ||
					(request.startAtMs !== undefined && request.startAtMs < 0n) ||
					(request.jitterMs !== undefined && request.jitterMs < 0n)
				)
					return { tag: "denied", val: "invalid-argument" };
				id = parseScheduleId(request.scheduleId);
				spec = parseIntervalCronSpec({
					every_ms: Number(request.everyMs),
					...(request.startAtMs !== undefined
						? { start_at_ms: Number(request.startAtMs) }
						: undefined),
				});
				if (request.jitterMs !== undefined && request.jitterMs !== 0n)
					return { tag: "denied", val: "unsupported" };
			} catch {
				return { tag: "denied", val: "invalid-argument" };
			}
			if (!permitted(id)) return { tag: "denied", val: "unavailable" };
			return boundary.run<Wit.ScheduleOutcome>(
				{ tag: "denied", val: "unavailable" },
				unknown(id),
				() => {
					if (!permitted(id))
						return Promise.resolve({ tag: "denied", val: "unavailable" });
					return Promise.resolve(invoke(id, spec)).then(
						(outcome) => translate(id, spec.everyMs, outcome),
						() => unknown(id),
					);
				},
			);
		},
		async cron(request: Wit.CronRequest): Promise<Wit.CronOutcome> {
			let id: ReturnType<typeof parseScheduleId>;
			let spec: ReturnType<typeof parseCronExpressionSpec>;
			try {
				if (request.scheduleId.length > 256)
					return { tag: "denied", val: "invalid-argument" };
				id = parseScheduleId(request.scheduleId);
				spec = parseCronExpressionSpec(request.expr);
			} catch {
				return { tag: "denied", val: "invalid-argument" };
			}
			if (!cronAllowed(id)) return { tag: "denied", val: "unavailable" };
			if (invokeCron === undefined)
				return { tag: "denied", val: "unsupported" };
			return boundary.run<Wit.CronOutcome>(
				{ tag: "denied", val: "unavailable" },
				unknownCron(id),
				() => {
					if (!cronAllowed(id))
						return Promise.resolve({ tag: "denied", val: "unavailable" });
					return Promise.resolve(invokeCron(id, spec)).then(
						(outcome) => translateCron(id, spec.expression, outcome),
						() => unknownCron(id),
					);
				},
			);
		},
		revoke() {
			revoked = true;
			revokeAsyncComponentHost(host);
		},
	});
	registerAsyncComponentHost(host, lifecycle, "scheduler");
	return host;
}
/* oxlint-enable anti-slop/no-runtime-typeof */
