import type * as Wit from "@hobo/runtime-wit/scheduler";

export interface SchedulerWitHost {
	readonly every: typeof Wit.every;
	readonly cron: typeof Wit.cron;
	readonly revoke: () => void;
}
export const SCHEDULER_WIT_INTERFACE = "hobo:scheduler/scheduler@0.1.0";
export const SCHEDULER_WIT_ALIAS = "hobo:scheduler/scheduler";
export type SchedulerAsyncImports = Readonly<{
	readonly [SCHEDULER_WIT_INTERFACE]: SchedulerWitHost;
	readonly [SCHEDULER_WIT_ALIAS]: SchedulerWitHost;
}>;
export interface SchedulerAsyncComponent<T> {
	readonly digest: string;
	readonly imports: readonly string[];
	readonly instantiate: (imports: SchedulerAsyncImports) => T | Promise<T>;
}
