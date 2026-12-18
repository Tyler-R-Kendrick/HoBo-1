import { describe, expect, it } from "vitest";
import {
	applyMutant,
	importersOf,
	isStale,
	rewriteImports,
} from "./mutation/tsrs-checker.mts";

describe("tsrs mutation checker", () => {
	it("applies a mutant at Stryker's zero-based line and column", () => {
		const text = "const a = 1;\nconst b = a + 2;\n";
		const location = {
			start: { line: 1, column: 10 },
			end: { line: 1, column: 15 },
		};
		expect(applyMutant(text, { location, replacement: "a - 2" })).toBe(
			"const a = 1;\nconst b = a - 2;\n",
		);
	});

	it("points relative imports at the named copies and leaves the rest", () => {
		const file = "/r/src/a/x.ts";
		const text = [
			'import { y } from "./y.js";',
			'export * from "../b/z.js";',
			'const w = await import("./w.js");',
			'import { core } from "@hobo/core";',
		].join("\n");
		const names = new Map([
			["/r/src/a/y.ts", "__tsrs1m7__y.ts"],
			["/r/src/b/z.ts", "__tsrs1__z.ts"],
		]);
		expect(rewriteImports(file, text, (t) => names.get(t))).toBe(
			[
				'import { y } from "./__tsrs1m7__y.js";',
				'export * from "../b/__tsrs1__z.js";',
				'const w = await import("./w.js");',
				'import { core } from "@hobo/core";',
			].join("\n"),
		);
	});

	it("finds every transitive importer of a file", () => {
		const sources = new Map([
			["/r/a.ts", 'import "./b.js";'],
			["/r/b.ts", 'import { c } from "./c.js";'],
			["/r/c.ts", "export const c = 1;"],
			["/r/d.ts", "export const d = 1;"],
		]);
		const importers = importersOf(sources);
		expect([...(importers.get("/r/c.ts") ?? [])].sort()).toEqual([
			"/r/a.ts",
			"/r/b.ts",
		]);
		expect(importers.get("/r/d.ts")?.size).toBe(0);
	});

	it("treats the mirror of a live process as in use", () => {
		expect(isStale(`tsrs-${process.pid}`)).toBe(false);
		expect(isStale("tsrs-2147483646")).toBe(true);
		expect(isStale("backup-1")).toBe(false);
	});
});
