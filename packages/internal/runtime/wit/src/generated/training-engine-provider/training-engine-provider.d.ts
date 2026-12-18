// world hobo:training-engine/training-engine-provider@0.1.0
export type * as HoboTrainingEngineTypes010 from './interfaces/hobo-training-engine-types.js'; // import hobo:training-engine/types@0.1.0
export * as trainingEngine from './interfaces/hobo-training-engine-training-engine.js'; // export hobo:training-engine/training-engine@0.1.0
/** Permanently stop this instance and dispose guest-owned host resources. */
export const _util: { stop(): void; whenIdle(): Promise<void>;  /** Test whether a value is a declared WIT result error from this instance. */
isComponentError(value: unknown): value is Error & { readonly payload: unknown }; };
