// world hobo:test-services/local-services@0.1.0
export type * as WasiBlobstoreBlobstore020 from './interfaces/wasi-blobstore-blobstore.js'; // import wasi:blobstore/blobstore@0.2.0
export type * as WasiKeyvalueStore020 from './interfaces/wasi-keyvalue-store.js'; // import wasi:keyvalue/store@0.2.0
/** Permanently stop this instance and dispose guest-owned host resources. */
export const _util: { stop(): void; whenIdle(): Promise<void>; };
