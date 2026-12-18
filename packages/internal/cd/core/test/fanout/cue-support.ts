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

export type Vet = (
	definition: string,
	value: JsonValue,
) => Readonly<{ ok: boolean; error: string }>;

export function vetter(schemaFile: string): Vet {
	const schema = resolve(here, "../../data-models", schemaFile);
	const scratch = mkdtempSync(join(tmpdir(), "hobo-cd-wp23-cue-"));
	let written = 0;
	return (definition, value) => {
		if (!cue) throw new Error("cue binary not found");
		written += 1;
		const file = join(scratch, `value-${written}.json`);
		writeFileSync(file, JSON.stringify(value));
		try {
			execFileSync(cue, ["vet", "-c", "-d", definition, schema, file], {
				stdio: "pipe",
			});
			return { ok: true, error: "" };
		} catch (error) {
			const stderr =
				error instanceof Error && "stderr" in error
					? String(error.stderr)
					: String(error);
			return { ok: false, error: stderr };
		}
	};
}
