// world hobo:secrets/secrets-guest@0.1.0
export type * as HoboSecretsStore010 from './interfaces/hobo-secrets-store.js'; // import hobo:secrets/store@0.1.0
/** Permanently stop this instance and dispose guest-owned host resources. */
export const _util: { stop(): void; whenIdle(): Promise<void>; };
