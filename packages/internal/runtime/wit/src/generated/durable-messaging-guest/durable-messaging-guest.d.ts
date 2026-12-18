// world hobo:durable-messaging/durable-messaging-guest@0.1.0
export type * as HoboDurableMessagingMessaging010 from './interfaces/hobo-durable-messaging-messaging.js'; // import hobo:durable-messaging/messaging@0.1.0
/** Permanently stop this instance and dispose guest-owned host resources. */
export const _util: { stop(): void; whenIdle(): Promise<void>; };
