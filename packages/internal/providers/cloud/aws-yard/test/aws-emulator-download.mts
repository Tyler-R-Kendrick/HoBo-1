import { execFile } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { rm, stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
const downloadParts = 8;

export async function downloadAwsEmulatorPackage(
	url: string,
	archive: string,
	size: number,
	fetchPart = async (range: string, path: string, bytes: number) =>
		(
			await exec(
				"curl",
				[
					"--fail",
					"--location",
					"--silent",
					"--show-error",
					"--retry",
					"2",
					"--retry-max-time",
					"100",
					"--max-time",
					"100",
					"--max-filesize",
					String(bytes),
					"--range",
					range,
					"--output",
					path,
					"--write-out",
					"%header{content-range}",
					url,
				],
				{ timeout: 105_000 },
			)
		).stdout.trim(),
): Promise<void> {
	const partSize = Math.ceil(size / downloadParts);
	const paths = Array.from(
		{ length: Math.ceil(size / partSize) },
		(_, i) => `${archive}.part-${i}`,
	);
	try {
		const results = await Promise.allSettled(
			paths.map(async (path, i) => {
				const start = i * partSize;
				const end = Math.min(size, start + partSize) - 1;
				const range = `${start}-${end}`;
				const bytes = end - start + 1;
				const contentRange = await fetchPart(range, path, bytes);
				if (
					contentRange !== `bytes ${range}/${size}` ||
					(await stat(path)).size !== bytes
				)
					throw new Error(
						`AWS emulator package range ${range} is incomplete or mismatched`,
					);
			}),
		);
		for (const result of results)
			if (result.status === "rejected") throw result.reason;
		async function* parts() {
			for (const path of paths) yield* createReadStream(path);
		}
		await pipeline(
			Readable.from(parts()),
			createWriteStream(archive, { flags: "wx" }),
		);
	} finally {
		await Promise.all(paths.map((path) => rm(path, { force: true })));
	}
}
