import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { JsonValue } from "@bufbuild/protobuf";

const here = dirname(fileURLToPath(import.meta.url));

function findCue(): string | undefined {
	try {
		execFileSync("cue", ["version"], { stdio: "ignore" });
		return "cue";
	} catch {
		return undefined;
	}
}

export const cue = findCue();

export function vetter(schemaFile: string) {
	const schema = resolve(here, "../../data-models", schemaFile);
	const scratch = mkdtempSync(join(tmpdir(), "hobo-cd-wp22-cue-"));
	let written = 0;
	return (definition: string, value: JsonValue): boolean => {
		if (!cue) throw new Error("cue binary not found");
		written += 1;
		const file = join(scratch, `value-${written}.json`);
		writeFileSync(file, JSON.stringify(value));
		try {
			execFileSync(cue, ["vet", "-c", "-d", definition, schema, file], {
				stdio: "pipe",
			});
			return true;
		} catch {
			return false;
		}
	};
}
