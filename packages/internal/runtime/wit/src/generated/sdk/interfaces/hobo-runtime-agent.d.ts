/** @module Interface hobo:runtime/agent@0.1.0 **/
/**
 * @throws {RuntimeError} To return the error of the result, throw it, or an `Error` that has it as its `payload`.
 */
export function run(name: string, messages: Array<AgentMessage>): Bytes;
/**
 * @throws {RuntimeError} To return the error of the result, throw it, or an `Error` that has it as its `payload`.
 */
export function tool(call: ToolCall): Bytes;
/**
 * @throws {RuntimeError} To return the error of the result, throw it, or an `Error` that has it as its `payload`.
 */
export function token(request: TokenRequest): TokenHandle;
export type AgentMessage = import('./hobo-runtime-types.js').AgentMessage;
export type Bytes = import('./hobo-runtime-types.js').Bytes;
export type RuntimeError = import('./hobo-runtime-types.js').RuntimeError;
export type TokenHandle = import('./hobo-runtime-types.js').TokenHandle;
export type TokenRequest = import('./hobo-runtime-types.js').TokenRequest;
export type ToolCall = import('./hobo-runtime-types.js').ToolCall;
