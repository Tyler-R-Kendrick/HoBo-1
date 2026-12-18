import { setImmediate } from "node:timers/promises";
import { crc32 } from "node:zlib";
import { fromBufferPromise } from "yauzl";
import type { Digest, Outcome } from "../ports.js";
import { sha256Digest } from "./digest.js";
import {
	DistributionBudget,
	type DistributionLimits,
	invalidDistribution,
} from "./distribution-budget.js";
import {
	ARTIFACT_REASON,
	isArtifactStoreError,
	reason,
	refusal,
} from "./reasons.js";
import { readTarDistribution } from "./tar-distribution.js";

async function readZipDistribution(
	bytes: Buffer,
	budget: DistributionBudget,
	signal?: AbortSignal,
) {
	const zip = await fromBufferPromise(bytes, {
		strictFileNames: true,
		validateEntrySizes: true,
	});
	const files = new Map<string, Uint8Array>();
	try {
		for await (const entry of zip.eachEntry()) {
			signal?.throwIfAborted();
			const {
				fileName,
				compressedSize,
				uncompressedSize,
				externalFileAttributes,
			} = entry;
			const kind = (externalFileAttributes >>> 16) & 0xf000;
			const directory = fileName.endsWith("/");
			if (
				entry.isEncrypted() ||
				(kind && kind !== (directory ? 0x4000 : 0x8000)) ||
				externalFileAttributes & 0x400 ||
				(!directory && externalFileAttributes & 0x10) ||
				!entry.fileNameRaw.equals(Buffer.from(fileName))
			)
				invalidDistribution();
			const name = budget.member(fileName, directory, uncompressedSize);
			budget.checkExpansion(uncompressedSize, compressedSize);
			const local = await zip.readLocalFileHeaderPromise(entry);
			if (
				!local.fileName.equals(entry.fileNameRaw) ||
				local.compressionMethod !== entry.compressionMethod ||
				local.generalPurposeBitFlag !== entry.generalPurposeBitFlag ||
				(!(entry.generalPurposeBitFlag & 8) &&
					(local.crc32 !== entry.crc32 ||
						local.uncompressedSize !== uncompressedSize ||
						local.compressedSize !== compressedSize))
			)
				invalidDistribution();
			const stream = await zip.openReadStreamPromise(entry);
			const content = Buffer.alloc(uncompressedSize);
			let offset = 0;
			for await (const chunk of stream) {
				signal?.throwIfAborted();
				if (
					!(chunk instanceof Uint8Array) ||
					offset + chunk.byteLength > uncompressedSize
				)
					invalidDistribution();
				content.set(chunk, offset);
				offset += chunk.byteLength;
			}
			if (offset !== uncompressedSize || crc32(content) !== entry.crc32)
				invalidDistribution();
			if (!directory) files.set(name, content);
		}
	} finally {
		zip.close();
	}
	return files;
}

export async function readArchive(
	bytes: Uint8Array,
	digest: Digest,
	signal?: AbortSignal,
	limits?: Partial<DistributionLimits>,
): Promise<Outcome<ReadonlyMap<string, Uint8Array>>> {
	try {
		signal?.throwIfAborted();
		const budget = new DistributionBudget(bytes.byteLength, limits);
		const source = Buffer.from(bytes);
		if (sha256Digest(source) !== digest)
			return refusal([
				reason(
					ARTIFACT_REASON.digestMismatch,
					"The original archive digest did not match the selected release.",
					"Acquire the exact verified archive before reading its members.",
				),
			]);
		await setImmediate(undefined, { signal });
		const files =
			source.readUInt32LE(0) === 0x04034b50
				? await readZipDistribution(source, budget, signal)
				: await readTarDistribution(source, budget, signal);
		signal?.throwIfAborted();
		if (!files.size) invalidDistribution();
		return {
			ok: true,
			value: new Map(
				[...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
			),
		};
	} catch (error) {
		if (signal?.aborted)
			return refusal([
				reason(
					ARTIFACT_REASON.unverifiable,
					"Distribution inspection was cancelled.",
					"Retry inspection when the release is still authorized.",
				),
			]);
		if (isArtifactStoreError(error)) return refusal([error.toReason()]);
		return refusal([
			reason(
				ARTIFACT_REASON.corrupt,
				"The archive is unreadable or truncated.",
				"Supply a complete ZIP, tar or gzip tar distribution.",
			),
		]);
	}
}
