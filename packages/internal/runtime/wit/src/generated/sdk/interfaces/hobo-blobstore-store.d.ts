/** @module Interface hobo:blobstore/store@0.1.0 **/
export function read(name: string): Promise<ReadOutcome>;
export function write(value: Object): Promise<MutationOutcome>;
export { _delete as delete };
declare function _delete(name: string): Promise<MutationOutcome>;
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
export interface Object {
  name: string,
  contentType: string,
  digest: string,
  size: bigint,
  body: Uint8Array,
}
export type ReadOutcome = ReadOutcomeOk | ReadOutcomeDenied;
export interface ReadOutcomeOk {
  tag: 'ok',
  val: Object | undefined,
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
