/** @module Interface hobo:keyvalue/store@0.1.0 **/
export function get(key: string): Promise<ReadOutcome>;
export function set(key: string, value: Uint8Array): Promise<MutationOutcome>;
export { _delete as delete };
declare function _delete(key: string): Promise<MutationOutcome>;
/**
 * # Variants
 *
 * ## `"invalid-argument"`
 *
 * ## `"forbidden"`
 *
 * ## `"capacity-exhausted"`
 *
 * ## `"unavailable"`
 */
export type DenialCode = "invalid-argument" | "forbidden" | "capacity-exhausted" | "unavailable";
export interface OperationIdentity {
  requestId: string,
  fingerprint: string,
}
export type ReadOutcome = ReadOutcomeOk | ReadOutcomeDenied;
export interface ReadOutcomeOk {
  tag: 'ok',
  val: Uint8Array | undefined,
}
export interface ReadOutcomeDenied {
  tag: 'denied',
  val: DenialCode,
}
export type MutationOutcome = MutationOutcomeOk | MutationOutcomeDenied | MutationOutcomeUnknown;
export interface MutationOutcomeOk {
  tag: 'ok',
}
export interface MutationOutcomeDenied {
  tag: 'denied',
  val: DenialCode,
}
export interface MutationOutcomeUnknown {
  tag: 'unknown',
  val: OperationIdentity | undefined,
}
