// world hobo:queue/queue-guest@0.1.0
export type * as HoboQueueQueue010 from './interfaces/hobo-queue-queue.js'; // import hobo:queue/queue@0.1.0
/** Permanently stop this instance and dispose guest-owned host resources. */
export const _util: { stop(): void; whenIdle(): Promise<void>; };
