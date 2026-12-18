// world hobo:keyvalue/keyvalue-guest@0.1.0
export type * as HoboKeyvalueStore010 from './interfaces/hobo-keyvalue-store.js'; // import hobo:keyvalue/store@0.1.0
/** Permanently stop this instance and dispose guest-owned host resources. */
export const _util: { stop(): void; whenIdle(): Promise<void>; };
