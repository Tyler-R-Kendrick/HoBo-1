/** @module Interface hobo:runtime/workflow@0.1.0 **/
/**
 * @throws {RuntimeError} To return the error of the result, throw it, or an `Error` that has it as its `payload`.
 */
export function runStep(name: string, input: Bytes, opts: StepOpts): Bytes;
export function sleep(durationMs: bigint): void;
/**
 * @throws {RuntimeError} To return the error of the result, throw it, or an `Error` that has it as its `payload`.
 */
export function emit(event: Event): bigint;
export function createHook(name: string): HookToken;
/**
 * @throws {RuntimeError} To return the error of the result, throw it, or an `Error` that has it as its `payload`.
 */
export function start(workflowName: string, input: Bytes, idempotencyKey: string | undefined): RunHandle;
export type Bytes = import('./hobo-runtime-types.js').Bytes;
export type Event = import('./hobo-runtime-types.js').Event;
export type HookToken = import('./hobo-runtime-types.js').HookToken;
export type RunHandle = import('./hobo-runtime-types.js').RunHandle;
export type RuntimeError = import('./hobo-runtime-types.js').RuntimeError;
export type StepOpts = import('./hobo-runtime-types.js').StepOpts;
