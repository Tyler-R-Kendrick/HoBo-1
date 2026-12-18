// world hobo:feature-flag/feature-flag-provider@0.1.0
export * as evaluation from './interfaces/hobo-feature-flag-evaluation.js'; // export hobo:feature-flag/evaluation@0.1.0
/** Permanently stop this instance and dispose guest-owned host resources. */
export const _util: { stop(): void; whenIdle(): Promise<void>; };
