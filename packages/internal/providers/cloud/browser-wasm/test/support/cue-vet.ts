import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const CUE_NAME = process.platform === "win32" ? "cue.exe" : "cue";
const CUE_VERSION = "v0.18.0";

function pathCueIsPinned(): boolean {
	try {
		return execFileSync(CUE_NAME, ["version"], { encoding: "utf8" }).includes(
			`cue version ${CUE_VERSION}`,
		);
	} catch {
		return false;
	}
}

function cueBinary(): string {
	if (process.env.HOBO_CUE_BIN) return process.env.HOBO_CUE_BIN;
	let directory = dirname(fileURLToPath(import.meta.url));
	for (;;) {
		const candidate = join(directory, ".tools", "cue", CUE_VERSION, CUE_NAME);
		if (existsSync(candidate)) return candidate;
		const parent = dirname(directory);
		if (parent === directory) {
			if (pathCueIsPinned()) return CUE_NAME;
			throw new Error(
				`pinned cue ${CUE_VERSION} not found in .tools or on PATH; run mise install or set HOBO_CUE_BIN`,
			);
		}
		directory = parent;
	}
}

export function cueVet(
	cueFile: string,
	definition: string,
	serializedJson: string,
): void {
	const directory = mkdtempSync(join(tmpdir(), "wp14-cue-"));
	try {
		const json = join(directory, "document.json");
		writeFileSync(json, serializedJson);
		execFileSync(
			cueBinary(),
			[
				"vet",
				fileURLToPath(new URL(`../../data-models/${cueFile}`, import.meta.url)),
				json,
				"-d",
				definition,
			],
			{ stdio: "pipe" },
		);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}
