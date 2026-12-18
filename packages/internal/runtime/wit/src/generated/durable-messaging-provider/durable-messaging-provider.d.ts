// world hobo:durable-messaging/durable-messaging-provider@0.1.0
export * as messaging from './interfaces/hobo-durable-messaging-messaging.js'; // export hobo:durable-messaging/messaging@0.1.0
/** Permanently stop this instance and dispose guest-owned host resources. */
export const _util: { stop(): void; whenIdle(): Promise<void>; };
