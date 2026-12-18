/** @module Interface hobo:secrets/store@0.1.0 **/
/**
 * Write a new secret version; returns the provider-assigned version id.
 *
 * @throws {string} To return the error of the result, throw it, or an `Error` that has it as its `payload`.
 */
export function put(name: string, value: Uint8Array): VersionId;
/**
 * Read the latest version and its value.
 *
 * @throws {string} To return the error of the result, throw it, or an `Error` that has it as its `payload`.
 */
export function access(name: string): [VersionId, Uint8Array];
/**
 * Read a pinned version (`.allow(access)` + version argument at the SDK layer).
 *
 * @throws {string} To return the error of the result, throw it, or an `Error` that has it as its `payload`.
 */
export function accessVersion(name: string, version: VersionId): Uint8Array;
/**
 * Enumerate version ids (newest-first) for audit and rollback.
 *
 * @throws {string} To return the error of the result, throw it, or an `Error` that has it as its `payload`.
 */
export function listVersions(name: string): Array<VersionId>;
export type VersionId = string;
