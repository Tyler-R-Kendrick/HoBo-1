/** @module Interface hobo:websocket/sockets@0.1.0 **/
export function limits(): Promise<LimitsOutcome>;
export function connect(endpoint: string): Promise<ConnectOutcome>;
export function send(peer: Connection, message: Frame): Promise<SendOutcome>;
export function subscribe(peer: Connection, topic: string): Promise<MembershipOutcome>;
export function unsubscribe(peer: Connection, topic: string): Promise<MembershipOutcome>;
export function broadcast(topic: string, message: Frame): Promise<BroadcastOutcome>;
export function close(peer: Connection, code: number, reason: string): Promise<CloseOutcome>;
export interface Connection {
  scope: string,
  id: string,
  generation: bigint,
}
export type Frame = FrameText | FrameBinary;
export interface FrameText {
  tag: 'text',
  val: string,
}
export interface FrameBinary {
  tag: 'binary',
  val: Uint8Array,
}
export interface SocketLimits {
  connections: number,
  topicsPerConnection: number,
  frameBytes: number,
  inFlight: number,
  sendTimeoutMs: bigint,
}
/**
 * # Variants
 *
 * ## `"invalid-argument"`
 *
 * ## `"forbidden"`
 *
 * ## `"unsupported"`
 *
 * ## `"closed"`
 *
 * ## `"capacity-exceeded"`
 *
 * ## `"unavailable"`
 */
export type RejectionCode = "invalid-argument" | "forbidden" | "unsupported" | "closed" | "capacity-exceeded" | "unavailable";
export type LimitsOutcome = LimitsOutcomeAvailable | LimitsOutcomeUnavailable;
export interface LimitsOutcomeAvailable {
  tag: 'available',
  val: SocketLimits,
}
export interface LimitsOutcomeUnavailable {
  tag: 'unavailable',
}
export type ConnectOutcome = ConnectOutcomeConnected | ConnectOutcomeRejected | ConnectOutcomeUnknown;
export interface ConnectOutcomeConnected {
  tag: 'connected',
  val: Connection,
}
export interface ConnectOutcomeRejected {
  tag: 'rejected',
  val: RejectionCode,
}
export interface ConnectOutcomeUnknown {
  tag: 'unknown',
}
export type SendOutcome = SendOutcomeAccepted | SendOutcomeRejected | SendOutcomeUnknown;
export interface SendOutcomeAccepted {
  tag: 'accepted',
}
export interface SendOutcomeRejected {
  tag: 'rejected',
  val: RejectionCode,
}
export interface SendOutcomeUnknown {
  tag: 'unknown',
}
export type MembershipOutcome = MembershipOutcomeCommitted | MembershipOutcomeRejected;
export interface MembershipOutcomeCommitted {
  tag: 'committed',
}
export interface MembershipOutcomeRejected {
  tag: 'rejected',
  val: RejectionCode,
}
export interface RecipientOutcome {
  connection: Connection,
  outcome: SendOutcome,
}
export type BroadcastOutcome = BroadcastOutcomeCompleted | BroadcastOutcomeRejected | BroadcastOutcomeUnknown;
export interface BroadcastOutcomeCompleted {
  tag: 'completed',
  val: Array<RecipientOutcome>,
}
export interface BroadcastOutcomeRejected {
  tag: 'rejected',
  val: RejectionCode,
}
export interface BroadcastOutcomeUnknown {
  tag: 'unknown',
}
export type CloseOutcome = CloseOutcomeAccepted | CloseOutcomeRejected | CloseOutcomeUnknown;
export interface CloseOutcomeAccepted {
  tag: 'accepted',
}
export interface CloseOutcomeRejected {
  tag: 'rejected',
  val: RejectionCode,
}
export interface CloseOutcomeUnknown {
  tag: 'unknown',
}
