/** @module Interface hobo:feature-flag/evaluation@0.1.0 **/
export function evaluateBoolean(input: BooleanRequest): Promise<BooleanOutcome>;
export interface Attribute {
  key: string,
  value: string,
}
export interface EvaluationContext {
  targetingKey?: string,
  attributes: Array<Attribute>,
}
export interface BooleanRequest {
  fallback: boolean,
  context: EvaluationContext,
}
export interface BooleanEvaluation {
  value: boolean,
  variant?: string,
  reason?: string,
  errorCode?: string,
  revision?: string,
}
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
export type BooleanOutcome = BooleanOutcomeEvaluated | BooleanOutcomeFallback | BooleanOutcomeDenied;
export interface BooleanOutcomeEvaluated {
  tag: 'evaluated',
  val: BooleanEvaluation,
}
export interface BooleanOutcomeFallback {
  tag: 'fallback',
  val: BooleanEvaluation,
}
export interface BooleanOutcomeDenied {
  tag: 'denied',
  val: DenialCode,
}
