import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonValue } from "@bufbuild/protobuf";

function findCue(): string | undefined {
	try {
		execFileSync("cue", ["version"], { stdio: "ignore" });
		return "cue";
	} catch {
		return undefined;
	}
}

export const cue = findCue();
const scratch = mkdtempSync(join(tmpdir(), "hobo-cd-wp5-cue-"));
let written = 0;

export function vets(
	schemaFile: string,
	definition: string,
	value: JsonValue,
): boolean {
	if (!cue) throw new Error("cue binary not found");
	written += 1;
	const file = join(scratch, `value-${written}.json`);
	writeFileSync(file, JSON.stringify(value));
	try {
		execFileSync(cue, ["vet", "-c", "-d", definition, schemaFile, file], {
			stdio: "pipe",
		});
		return true;
	} catch {
		return false;
	}
}
