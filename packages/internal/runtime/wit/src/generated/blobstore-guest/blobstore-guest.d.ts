// world hobo:blobstore/blobstore-guest@0.1.0
export type * as HoboBlobstoreStore010 from './interfaces/hobo-blobstore-store.js'; // import hobo:blobstore/store@0.1.0
/** Permanently stop this instance and dispose guest-owned host resources. */
export const _util: { stop(): void; whenIdle(): Promise<void>; };
