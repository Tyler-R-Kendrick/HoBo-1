// world hobo:keyvalue/keyvalue-provider@0.1.0
export * as store from './interfaces/hobo-keyvalue-store.js'; // export hobo:keyvalue/store@0.1.0
/** Permanently stop this instance and dispose guest-owned host resources. */
export const _util: { stop(): void; whenIdle(): Promise<void>; };
