// world hobo:websocket/websocket-guest@0.1.0
export type * as HoboWebsocketSockets010 from './interfaces/hobo-websocket-sockets.js'; // import hobo:websocket/sockets@0.1.0
export * as handler from './interfaces/hobo-websocket-handler.js'; // export hobo:websocket/handler@0.1.0
/** Permanently stop this instance and dispose guest-owned host resources. */
export const _util: { stop(): void; whenIdle(): Promise<void>; };
