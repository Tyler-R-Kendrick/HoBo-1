import type * as Wit from "@hobo/runtime-wit/job";

export interface JobWitHost {
	readonly submit: typeof Wit.submit;
	readonly revoke: () => void;
}
export const JOB_WIT_INTERFACE = "hobo:job/job@0.1.0";
export const JOB_WIT_ALIAS = "hobo:job/job";
export type JobAsyncImports = Readonly<{
	readonly [JOB_WIT_INTERFACE]: JobWitHost;
	readonly [JOB_WIT_ALIAS]: JobWitHost;
}>;
export interface JobAsyncComponent<T> {
	readonly digest: string;
	readonly imports: readonly string[];
	readonly instantiate: (imports: JobAsyncImports) => T | Promise<T>;
}
