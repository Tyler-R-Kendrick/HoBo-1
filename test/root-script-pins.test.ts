import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";

test("fast test script is root-only and full quiet unit lane remains explicit", () => {
	const packageJson = JSON.parse(readFileSync("package.json", "utf8")) as {
		scripts: Record<string, string>;
	};

	assert.equal(
		packageJson.scripts["test:fast"],
		"node scripts/dev/run-tests.ts --quiet --no-artifacts",
	);
	assert.equal(
		packageJson.scripts["test:unit:quiet"],
		"node scripts/dev/run-unit-tests.ts --quiet",
	);
	assert.equal(
		packageJson.scripts["lint:slop"],
		"NODE_COMPILE_CACHE=node_modules/.cache/node-compile-cache node --experimental-strip-types --no-warnings scripts/checks/lint.mts --engine=slop",
	);
	assert.equal(
		packageJson.scripts["lint:slop:changed"],
		"node --experimental-strip-types --no-warnings scripts/checks/lint-slop-changed.mts",
	);
	assert.equal(
		packageJson.scripts.typecheck,
		'turbo run typecheck --filter "./packages/**" --filter "./apps/*" --filter "./tools/*" --concurrency=100%',
	);
});
