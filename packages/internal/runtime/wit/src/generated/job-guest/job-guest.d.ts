// world hobo:job/job-guest@0.1.0
export type * as HoboJobJob010 from './interfaces/hobo-job-job.js'; // import hobo:job/job@0.1.0
/** Permanently stop this instance and dispose guest-owned host resources. */
export const _util: { stop(): void; whenIdle(): Promise<void>; };
