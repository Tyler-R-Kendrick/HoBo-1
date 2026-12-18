import { resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { overlayCompilerHost } from "../src/typescript-project-engine.js";

describe("TypeScript codegen compiler host", () => {
	it("reuses default library syntax trees without caching source overrides", () => {
		const languageVersion = ts.ScriptTarget.ES2022;
		const options: ts.CompilerOptions = { target: languageVersion };
		const defaultLib = ts.getDefaultLibFilePath(options);
		const firstHost = overlayCompilerHost(options, new Map());
		const secondHost = overlayCompilerHost(options, new Map());
		const first = firstHost.getSourceFile(defaultLib, languageVersion);
		const second = secondHost.getSourceFile(defaultLib, languageVersion);
		if (!first || !second) throw new Error("default library did not load");
		expect(second).toBe(first);

		const source = resolve("src/_generated/index.ts");
		const original = overlayCompilerHost(
			options,
			new Map([[source, "export const value = 1;"]]),
		).getSourceFile(source, languageVersion);
		const changed = overlayCompilerHost(
			options,
			new Map([[source, "export const value = 2;"]]),
		).getSourceFile(source, languageVersion);
		if (!original || !changed) throw new Error("source override did not load");
		expect(changed).not.toBe(original);
		expect(changed.text).toBe("export const value = 2;");
	});
	it("shares dependency snapshots across emission passes without masking edits or forced reparses", () => {
		const target = ts.ScriptTarget.ES2022;
		const file = resolve(
			"virtual-overlay/node_modules/example/types/index.d.ts",
		);
		const snapshot = (value: number) =>
			overlayCompilerHost(
				{ target },
				new Map([[file, `export declare const value: ${value};`]]),
			);
		const initial = snapshot(1);
		expect(
			initial.directoryExists?.(
				resolve("virtual-overlay/node_modules/example"),
			),
		).toBe(true);
		expect(
			initial.directoryExists?.(
				resolve("virtual-overlay/node_modules/examples"),
			),
		).toBe(false);
		const first = initial.getSourceFile(file, target);
		expect(first?.text).toBe("export declare const value: 1;");
		expect(snapshot(1).getSourceFile(file, target)).toBe(first);
		expect(snapshot(1).getSourceFile(file, target, undefined, true)).not.toBe(
			first,
		);
		const changed = snapshot(2).getSourceFile(file, target);
		expect(changed).not.toBe(first);
		expect(changed?.text).toBe("export declare const value: 2;");
		expect(snapshot(1).getSourceFile(file, target)?.text).toBe(first?.text);
	});
});
