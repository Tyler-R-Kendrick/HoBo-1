// world hobo:websocket/websocket-provider@0.1.0
export * as sockets from './interfaces/hobo-websocket-sockets.js'; // export hobo:websocket/sockets@0.1.0
/** Permanently stop this instance and dispose guest-owned host resources. */
export const _util: { stop(): void; whenIdle(): Promise<void>; };
