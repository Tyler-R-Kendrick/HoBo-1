import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { typescriptLoaderFile } from "../src/typescript-loader-file.js";

const dirs: string[] = [];

afterEach(async () => {
	for (const dir of dirs.splice(0))
		await rm(dir, { recursive: true, force: true });
});

async function project(files: Record<string, string>): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "hobo-ts-loader-"));
	dirs.push(dir);
	await writeFile(join(dir, "package.json"), '{ "type": "module" }\n');
	for (const [name, source] of Object.entries(files))
		await writeFile(join(dir, name), source);
	return dir;
}

describe("the CLI's TypeScript loader", () => {
	it("runs enums, parameter properties and .js specifiers of .ts files", async () => {
		const dir = await project({
			"shape.ts":
				"export enum Kind { Web = 'web' }\nexport class Box { constructor(readonly kind: Kind) {} }\n",
			"main.ts":
				"import { Box, Kind } from './shape.js';\nconst box: Box = new Box(Kind.Web);\nconsole.log(box.kind);\n",
		});
		const run = spawnSync(
			process.execPath,
			["--import", typescriptLoaderFile(), join(dir, "main.ts")],
			{ encoding: "utf8" },
		);
		expect(run.stderr).toBe("");
		expect(run.stdout).toBe("web\n");
	});

	it("loads a module again under a query that names a fresh instance", async () => {
		const dir = await project({
			"count.ts": "export const loaded: number = Date.now() + Math.random();\n",
			"main.ts": [
				"const url = new URL('./count.ts', import.meta.url).href;",
				"const first = await import(`${url}?hobo-import=1`);",
				"const second = await import(`${url}?hobo-import=2`);",
				"console.log(first.loaded === second.loaded ? 'same' : 'fresh');",
			].join("\n"),
		});
		const run = spawnSync(
			process.execPath,
			["--import", typescriptLoaderFile(), join(dir, "main.ts")],
			{ encoding: "utf8" },
		);
		expect(run.stderr).toBe("");
		expect(run.stdout).toBe("fresh\n");
	});
});
