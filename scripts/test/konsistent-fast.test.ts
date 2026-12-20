import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { checkFilesystemConventions } from "../checks/konsistent-fast.mts";
import type { JsonValue } from "../lib/json-helpers.mts";

const scratch: string[] = [];
after(() => {
	for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

function fixture(config: JsonValue): string {
	const root = mkdtempSync(join(tmpdir(), "hobo-konsistent-fast-"));
	scratch.push(root);
	writeFileSync(join(root, "konsistent.json"), JSON.stringify(config));
	return root;
}

describe("konsistent-fast", () => {
	it("accepts matching directories and respects negated patterns", () => {
		const root = fixture({
			conventions: [
				{
					name: "layout",
					paths: ["packages/{name}", "!packages/skip"],
					must: { haveType: "directory", haveFiles: ["package.json", "src"] },
				},
			],
		});
		mkdirSync(join(root, "packages/good/src"), { recursive: true });
		writeFileSync(join(root, "packages/good/package.json"), "{}");
		mkdirSync(join(root, "packages/skip"), { recursive: true });
		const result = checkFilesystemConventions(root);
		assert.equal(result.delegated, false);
		assert.equal(result.checked, 1);
		assert.deepEqual(result.violations, []);
	});

	it("reports missing required files and wrong explicit file types", () => {
		const root = fixture({
			conventions: [
				{
					name: "layout",
					paths: ["packages/{name}", "packages/not-a-dir"],
					must: { haveType: "directory", haveFiles: ["package.json", "src"] },
				},
			],
		});
		mkdirSync(join(root, "packages/missing"), { recursive: true });
		writeFileSync(join(root, "packages/sibling.ts"), "x");
		writeFileSync(join(root, "packages/not-a-dir"), "x");
		const result = checkFilesystemConventions(root);
		assert.equal(result.delegated, false);
		assert.equal(result.checked, 2);
		assert.ok(
			result.violations.some((v) =>
				v.includes('missing required "package.json"'),
			),
		);
		assert.ok(result.violations.some((v) => v.includes("expected directory")));
	});

	it("delegates when non-filesystem rules are configured", () => {
		const root = fixture({
			conventions: [
				{
					name: "imports",
					paths: ["packages/{name}"],
					must: { notImport: ["fs"] },
				},
			],
		});
		const result = checkFilesystemConventions(root);
		assert.equal(result.delegated, true);
	});
});
