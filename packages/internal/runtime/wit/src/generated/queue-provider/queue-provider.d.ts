// world hobo:queue/queue-provider@0.1.0
export * as queue from './interfaces/hobo-queue-queue.js'; // export hobo:queue/queue@0.1.0
/** Permanently stop this instance and dispose guest-owned host resources. */
export const _util: { stop(): void; whenIdle(): Promise<void>; };
