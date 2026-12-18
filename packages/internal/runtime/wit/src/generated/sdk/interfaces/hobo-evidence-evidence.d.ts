/** @module Interface hobo:evidence/evidence@0.1.0 **/
/**
 * @throws {string} To return the error of the result, throw it, or an `Error` that has it as its `payload`.
 */
export function submit(item: EvidenceRecord): string;
/**
 * @throws {string} To return the error of the result, throw it, or an `Error` that has it as its `payload`.
 */
export function beginArtifact(metadata: ArtifactMetadata): ArtifactWriter;
/**
 * # Variants
 *
 * ## `"status"`
 *
 * ## `"test"`
 *
 * ## `"feature"`
 *
 * ## `"decision"`
 *
 * ## `"diagram"`
 *
 * ## `"screenshot"`
 *
 * ## `"recording"`
 *
 * ## `"replay"`
 *
 * ## `"annotation"`
 *
 * ## `"note"`
 */
export type Kind = "status" | "test" | "feature" | "decision" | "diagram" | "screenshot" | "recording" | "replay" | "annotation" | "note";
export interface ArtifactMetadata {
  title: string,
  mediaType: string,
}
export interface ArtifactRef {
  id: string,
  mediaType: string,
  sha256: string,
  size: bigint,
}
export interface EvidenceRecord {
  kind: Kind,
  title: string,
  summary: string,
  subject: string,
  artifactRefs: Array<string>,
  sourceRef?: string,
}

export class ArtifactWriter {
  /**
   * This type does not have a public constructor.
   */
  private constructor();
  /**
  * @throws {string} To return the error of the result, throw it, or an `Error` that has it as its `payload`.
  */
  write(chunk: Uint8Array): void;
  /**
  * @throws {string} To return the error of the result, throw it, or an `Error` that has it as its `payload`.
  */
  finish(): ArtifactRef;
}
