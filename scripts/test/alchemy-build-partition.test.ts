import { resolve } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

it("builds every adapter source in one of the bounded TypeScript projects", () => {
	const root = resolve(
		import.meta.dirname,
		"../../packages/internal/providers/iac/alchemy",
	);
	const files = (name: string): string[] => {
		const path = resolve(root, name);
		const config = ts.readConfigFile(path, ts.sys.readFile);
		expect(config.error).toBeUndefined();
		const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
		expect(parsed.errors).toEqual([]);
		return parsed.fileNames.sort();
	};
	const original = files("tsconfig.json");
	const split = [
		...new Set([
			...files("tsconfig.build.json"),
			...files("tsconfig.domain-build.json"),
		]),
	].sort();
	expect(original.length).toBeGreaterThan(0);
	expect(split).toEqual(original);
});
