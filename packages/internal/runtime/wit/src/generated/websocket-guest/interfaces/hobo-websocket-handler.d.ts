/** @module Interface hobo:websocket/handler@0.1.0 **/
export function onOpen(peer: Connection, metadata: OpenMetadata): Promise<CallbackOutcome>;
export function onMessage(peer: Connection, message: Frame): Promise<CallbackOutcome>;
export function onClose(peer: Connection, metadata: CloseMetadata): Promise<CallbackOutcome>;
export type Connection = import('./hobo-websocket-sockets.js').Connection;
export type Frame = import('./hobo-websocket-sockets.js').Frame;
export type RejectionCode = import('./hobo-websocket-sockets.js').RejectionCode;
export interface OpenMetadata {
  path: string,
  protocol?: string,
}
export interface CloseMetadata {
  code: number,
  reason: string,
  clean: boolean,
}
export type CallbackOutcome = CallbackOutcomeHandled | CallbackOutcomeRejected | CallbackOutcomeUnknown;
export interface CallbackOutcomeHandled {
  tag: 'handled',
}
export interface CallbackOutcomeRejected {
  tag: 'rejected',
  val: RejectionCode,
}
export interface CallbackOutcomeUnknown {
  tag: 'unknown',
}
