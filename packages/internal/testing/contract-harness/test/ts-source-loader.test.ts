import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const LOADER = createRequire(import.meta.url).resolve(
	"@hobo/testing-contract-harness/ts-source-loader",
);

function runEntry(files: Record<string, string>): string {
	const dir = mkdtempSync(join(tmpdir(), "ts-source-loader-"));
	try {
		for (const [name, text] of Object.entries(files))
			writeFileSync(join(dir, name), text);
		return execFileSync(
			process.execPath,
			[
				"--experimental-transform-types",
				"--import",
				LOADER,
				join(dir, "main.ts"),
			],
			{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

describe("ts-source-loader", () => {
	it("resolves a relative .js import to its .ts source", () => {
		expect(
			runEntry({
				"main.ts": `import { value } from "./dep.js";\nconsole.log(value);\n`,
				"dep.ts": `export const value: number = 42;\n`,
			}).trim(),
		).toBe("42");
	});

	it("keeps a missing module an error", () => {
		expect(() => runEntry({ "main.ts": `import "./absent.js";\n` })).toThrow(
			/ERR_MODULE_NOT_FOUND/u,
		);
	});
});
