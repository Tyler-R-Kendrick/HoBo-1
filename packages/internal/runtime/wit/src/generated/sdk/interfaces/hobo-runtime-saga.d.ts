/** @module Interface hobo:runtime/saga@0.1.0 **/
/**
 * @throws {RuntimeError} To return the error of the result, throw it, or an `Error` that has it as its `payload`.
 */
export function on(filter: SubscriptionFilter): Subscription;
/**
 * @throws {RuntimeError} To return the error of the result, throw it, or an `Error` that has it as its `payload`.
 */
export function emit(event: Event): bigint;
/**
 * @throws {RuntimeError} To return the error of the result, throw it, or an `Error` that has it as its `payload`.
 */
export function compensate(compensation: Compensation): bigint;
export type Compensation = import('./hobo-runtime-types.js').Compensation;
export type Event = import('./hobo-runtime-types.js').Event;
export type RuntimeError = import('./hobo-runtime-types.js').RuntimeError;
export type Subscription = import('./hobo-runtime-types.js').Subscription;
export type SubscriptionFilter = import('./hobo-runtime-types.js').SubscriptionFilter;
