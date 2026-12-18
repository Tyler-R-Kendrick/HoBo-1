/** @module Interface hobo:scheduler/scheduler@0.1.0 **/
export function every(request: EveryRequest): Promise<ScheduleOutcome>;
export function cron(request: CronRequest): Promise<CronOutcome>;
/**
 * # Variants
 *
 * ## `"invalid-argument"`
 *
 * ## `"conflict"`
 *
 * ## `"unsupported"`
 *
 * ## `"unavailable"`
 */
export type DenialCode = "invalid-argument" | "conflict" | "unsupported" | "unavailable";
export interface EveryRequest {
  scheduleId: string,
  everyMs: bigint,
  startAtMs?: bigint,
  jitterMs?: bigint,
}
export interface CronRequest {
  scheduleId: string,
  expr: string,
}
export interface ScheduleRef {
  scheduleId: string,
  everyMs: bigint,
  nextFireAt: string,
  deduped: boolean,
}
export type ScheduleOutcome = ScheduleOutcomeOk | ScheduleOutcomeDenied | ScheduleOutcomeUnknown;
export interface ScheduleOutcomeOk {
  tag: 'ok',
  val: ScheduleRef,
}
export interface ScheduleOutcomeDenied {
  tag: 'denied',
  val: DenialCode,
}
export interface ScheduleOutcomeUnknown {
  tag: 'unknown',
  val: string,
}
export interface CronRef {
  scheduleId: string,
  expr: string,
  nextFireAt: string,
  deduped: boolean,
}
export type CronOutcome = CronOutcomeOk | CronOutcomeDenied | CronOutcomeUnknown;
export interface CronOutcomeOk {
  tag: 'ok',
  val: CronRef,
}
export interface CronOutcomeDenied {
  tag: 'denied',
  val: DenialCode,
}
export interface CronOutcomeUnknown {
  tag: 'unknown',
  val: string,
}
