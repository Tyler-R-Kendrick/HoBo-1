// world hobo:notification/notification-guest@0.1.0
export type * as HoboNotificationNotification010 from './interfaces/hobo-notification-notification.js'; // import hobo:notification/notification@0.1.0
/** Permanently stop this instance and dispose guest-owned host resources. */
export const _util: { stop(): void; whenIdle(): Promise<void>; };
