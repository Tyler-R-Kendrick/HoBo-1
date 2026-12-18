// world hobo:feature-flag/feature-flag-guest@0.1.0
export type * as HoboFeatureFlagEvaluation010 from './interfaces/hobo-feature-flag-evaluation.js'; // import hobo:feature-flag/evaluation@0.1.0
/** Permanently stop this instance and dispose guest-owned host resources. */
export const _util: { stop(): void; whenIdle(): Promise<void>; };
