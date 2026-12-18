// world hobo:blobstore/blobstore-provider@0.1.0
export * as store from './interfaces/hobo-blobstore-store.js'; // export hobo:blobstore/store@0.1.0
/** Permanently stop this instance and dispose guest-owned host resources. */
export const _util: { stop(): void; whenIdle(): Promise<void>; };
