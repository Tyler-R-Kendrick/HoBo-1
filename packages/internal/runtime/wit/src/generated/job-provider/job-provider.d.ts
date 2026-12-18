// world hobo:job/job-provider@0.1.0
export * as job from './interfaces/hobo-job-job.js'; // export hobo:job/job@0.1.0
/** Permanently stop this instance and dispose guest-owned host resources. */
export const _util: { stop(): void; whenIdle(): Promise<void>; };
