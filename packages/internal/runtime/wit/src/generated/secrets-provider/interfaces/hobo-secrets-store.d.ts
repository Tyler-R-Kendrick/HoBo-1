/** @module Interface hobo:secrets/store@0.1.0 **/
/**
 * Write a new secret version; returns the provider-assigned version id.
 *
 * @throws {Error & { payload: string }} The error of the result, as the `payload` of the thrown error.
 */
export function put(name: string, value: Uint8Array): VersionId;
/**
 * Read the latest version and its value.
 *
 * @throws {Error & { payload: string }} The error of the result, as the `payload` of the thrown error.
 */
export function access(name: string): [VersionId, Uint8Array];
/**
 * Read a pinned version (`.allow(access)` + version argument at the SDK layer).
 *
 * @throws {Error & { payload: string }} The error of the result, as the `payload` of the thrown error.
 */
export function accessVersion(name: string, version: VersionId): Uint8Array;
/**
 * Enumerate version ids (newest-first) for audit and rollback.
 *
 * @throws {Error & { payload: string }} The error of the result, as the `payload` of the thrown error.
 */
export function listVersions(name: string): Array<VersionId>;
export type VersionId = string;
