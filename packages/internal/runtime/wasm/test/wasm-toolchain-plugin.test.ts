import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
	resolveJcoTool,
	WASM_TOOLCHAIN_PLUGIN,
	wasmToolchainPluginDir,
} from "../src/index.js";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function hoboHome(): string {
	const dir = mkdtempSync(join(tmpdir(), "hobo-wasm-plugin-"));
	dirs.push(dir);
	return dir;
}

function installPlugin(home: string, version: string): string {
	const jco = join(
		wasmToolchainPluginDir(home),
		"node_modules",
		"@bytecodealliance",
		"jco",
	);
	mkdirSync(join(jco, "src"), { recursive: true });
	writeFileSync(
		join(jco, "package.json"),
		JSON.stringify({ version, bin: { jco: "src/jco.js" } }),
	);
	writeFileSync(join(jco, "src", "jco.js"), "");
	return join(jco, "src", "jco.js");
}

describe("the wasm component toolchain plugin", () => {
	it("lives under the HoBo home's plugins directory", () => {
		expect(wasmToolchainPluginDir("/h")).toBe(
			join("/h", "plugins", WASM_TOOLCHAIN_PLUGIN),
		);
	});

	it("is preferred over the CLI's own dependency once installed", () => {
		const home = hoboHome();
		const bin = installPlugin(home, "9.9.9");
		expect(resolveJcoTool(home)).toEqual({
			binPath: bin,
			version: "9.9.9",
			source: "plugin",
		});
	});

	it("falls back to the CLI's own dependency when no plugin is installed", () => {
		expect(resolveJcoTool(hoboHome()).source).toBe("package");
	});
});
