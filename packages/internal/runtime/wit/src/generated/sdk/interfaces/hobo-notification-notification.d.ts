/** @module Interface hobo:notification/notification@0.1.0 **/
export function send(input: Request): Promise<Outcome>;
export interface Request {
  attemptId: string,
  body: string,
  subject?: string,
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
 */
export type Rejection = "invalid-argument" | "unauthorized" | "capacity";
export type Outcome = OutcomeAccepted | OutcomeRejected | OutcomeUnknown;
export interface OutcomeAccepted {
  tag: 'accepted',
  val: Accepted,
}
export interface OutcomeRejected {
  tag: 'rejected',
  val: Rejection,
}
export interface OutcomeUnknown {
  tag: 'unknown',
  val: string,
}
