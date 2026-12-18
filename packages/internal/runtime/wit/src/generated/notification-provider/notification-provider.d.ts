// world hobo:notification/notification-provider@0.1.0
export * as notification from './interfaces/hobo-notification-notification.js'; // export hobo:notification/notification@0.1.0
/** Permanently stop this instance and dispose guest-owned host resources. */
export const _util: { stop(): void; whenIdle(): Promise<void>; };
