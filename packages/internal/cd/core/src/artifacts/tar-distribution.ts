import { setImmediate } from "node:timers/promises";
import { createGunzip } from "node:zlib";
import { Header, Pax } from "tar";
import {
	type DistributionBudget,
	invalidDistribution,
} from "./distribution-budget.js";

const block = 512;

async function* tarChunks(
	source: Buffer,
	budget: DistributionBudget,
	signal?: AbortSignal,
) {
	if (source.readUInt16BE(0) !== 0x1f8b) {
		for (let position = 0; position < source.length; position += 65536) {
			if (position && position % (16 * 1024 * 1024) === 0)
				await setImmediate(undefined, { signal });
			yield source.subarray(position, position + 65536);
		}
		return;
	}
	const gunzip = createGunzip({ chunkSize: 65536 });
	try {
		gunzip.end(source);
		let expanded = 0;
		for await (const chunk of gunzip) {
			signal?.throwIfAborted();
			if (!Buffer.isBuffer(chunk)) invalidDistribution();
			expanded += chunk.byteLength;
			budget.checkExpansion(expanded);
			yield chunk;
		}
	} finally {
		gunzip.destroy();
	}
}

export async function readTarDistribution(
	source: Buffer,
	budget: DistributionBudget,
	signal?: AbortSignal,
) {
	const files = new Map<string, Uint8Array>();
	const chunks = tarChunks(source, budget, signal);
	let remaining: Uint8Array = Buffer.alloc(0);
	async function take(length: number) {
		const result = Buffer.alloc(length);
		let offset = 0;
		while (offset < length) {
			if (!remaining.byteLength) {
				const next = await chunks.next();
				if (next.done) invalidDistribution();
				remaining = next.value;
			}
			const amount = Math.min(length - offset, remaining.byteLength);
			result.set(remaining.subarray(0, amount), offset);
			remaining = remaining.subarray(amount);
			offset += amount;
		}
		return result;
	}
	let extended: Pax | undefined;
	let count = 0;
	try {
		for (;;) {
			if (++count % 128 === 0) await setImmediate(undefined, { signal });
			signal?.throwIfAborted();
			const chunk = await take(block);
			if (chunk.every((byte) => byte === 0)) {
				if (extended || (await take(block)).some((byte) => byte !== 0))
					invalidDistribution();
				let trailing = remaining.byteLength;
				if (remaining.some((byte) => byte !== 0)) invalidDistribution();
				for await (const rest of chunks) {
					if (rest.some((byte) => byte !== 0)) invalidDistribution();
					trailing += rest.byteLength;
				}
				if (trailing % block) invalidDistribution();
				break;
			}
			const header = new Header(chunk, 0, extended);
			if (!header.cksumValid || header.linkpath || extended?.linkpath)
				invalidDistribution();
			const size = header.size;
			if (size === undefined || !Number.isSafeInteger(size) || size < 0)
				invalidDistribution();
			if (
				header.type === "ExtendedHeader" ||
				header.type === "NextFileHasLongPath"
			) {
				budget.countMember();
				if (extended || size > 65536) invalidDistribution();
				const meta = (await take(size)).toString("utf8");
				extended =
					header.type === "ExtendedHeader"
						? Pax.parse(meta)
						: new Pax({ path: meta.replace(/\0$/u, "") });
			} else {
				const directory = header.type === "Directory";
				if (!directory && header.type !== "File" && header.type !== "OldFile")
					invalidDistribution();
				const name = budget.member(header.path ?? "", directory, size);
				if (!directory) files.set(name, await take(size));
				extended = undefined;
			}
			const padding = (block - (size % block)) % block;
			if (padding && (await take(padding)).some((byte) => byte !== 0))
				invalidDistribution();
		}
	} finally {
		await chunks.return(undefined);
	}
	return files;
}
