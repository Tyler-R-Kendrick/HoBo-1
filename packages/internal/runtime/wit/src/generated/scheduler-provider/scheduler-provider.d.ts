// world hobo:scheduler/scheduler-provider@0.1.0
export * as scheduler from './interfaces/hobo-scheduler-scheduler.js'; // export hobo:scheduler/scheduler@0.1.0
/** Permanently stop this instance and dispose guest-owned host resources. */
export const _util: { stop(): void; whenIdle(): Promise<void>; };
