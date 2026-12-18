import { spawnSync } from "node:child_process";
import { join } from "node:path";

const cue = process.env.HOBO_CUE_BIN || "cue";

export function vetRecord<T>(schema: string, definition: string, document: T) {
	const result = spawnSync(
		cue,
		[
			"vet",
			"-c",
			"-d",
			definition,
			join(import.meta.dirname, "../data-models", schema),
			"json:",
			"-",
		],
		{ input: JSON.stringify(document), encoding: "utf8", timeout: 10_000 },
	);
	if (result.error) throw result.error;
	if (result.status !== 0 && result.status !== 1) {
		throw new Error(
			`cue vet failed (${result.signal ?? result.status}): ${result.stderr}`,
		);
	}
	return result;
}
