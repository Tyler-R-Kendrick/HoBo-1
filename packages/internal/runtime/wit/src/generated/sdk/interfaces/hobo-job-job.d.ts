/** @module Interface hobo:job/job@0.1.0 **/
export function submit(request: SubmitRequest): Promise<SubmitOutcome>;
export interface SubmitRequest {
  attemptId: string,
  payload: Uint8Array,
}
export interface Accepted {
  attemptId: string,
  receipt: string,
}
/**
 * # Variants
 *
 * ## `"invalid-argument"`
 *
 * ## `"unauthorized"`
 *
 * ## `"capacity"`
 *
 * ## `"unavailable"`
 */
export type Rejection = "invalid-argument" | "unauthorized" | "capacity" | "unavailable";
export type SubmitOutcome = SubmitOutcomeAccepted | SubmitOutcomeRejected | SubmitOutcomeUnknown;
export interface SubmitOutcomeAccepted {
  tag: 'accepted',
  val: Accepted,
}
export interface SubmitOutcomeRejected {
  tag: 'rejected',
  val: Rejection,
}
export interface SubmitOutcomeUnknown {
  tag: 'unknown',
  val: string,
}
