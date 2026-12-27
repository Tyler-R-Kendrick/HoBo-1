import { build } from "esbuild";
import { resolve } from "node:path";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";

const sdk = resolve(".sdk");
assert.equal(
	execFileSync("git", ["-C", sdk, "rev-parse", "HEAD"], {
		encoding: "utf8",
	}).trim(),
	"8c6b19b492282df029e6f9e0e803934ee9c56c0d",
);
assert.equal(
	execFileSync("git", ["-C", sdk, "status", "--porcelain"], {
		encoding: "utf8",
	}).trim(),
	"",
);
const current = resolve(".current");
assert.equal(
	execFileSync("git", ["-C", current, "rev-parse", "HEAD"], {
		encoding: "utf8",
	}).trim(),
	"e304e5c713d8eaf1cb0a37d36b7a746ddffadddc",
);
assert.equal(
	execFileSync("git", ["-C", current, "status", "--porcelain"], {
		encoding: "utf8",
	}).trim(),
	"",
);
const kernel = resolve(current, "packages/internal/core/kernel/src");
await build({
	entryPoints: ["proof.ts"],
	bundle: true,
	external: [
		"yaml",
		"zod",
		"@bufbuild/protobuf",
		"@bufbuild/protobuf/codegenv2",
	],
	platform: "node",
	target: "node24",
	format: "esm",
	outfile: ".proof.mjs",
	alias: {
		"@hobo/core/freshness": resolve(kernel, "freshness.ts"),
		"@hobo/ci-core/runner-routing/tiers": resolve(
			current,
			"packages/internal/ci/core/src/runner-routing/tiers.ts",
		),
		"@hobo/ci-core/runner-order": resolve("order.ts"),
		"@hobo/ci-core": resolve("ci.ts"),
		"@hobo/secrets-locators/credential-patterns": resolve(
			current,
			"packages/internal/providers/secrets/locators/src/credential-patterns.ts",
		),
		"@hobo/redaction": resolve(
			current,
			"packages/internal/core/redaction/src/provider-redaction.ts",
		),
		"@hobo/ci-runner-catalog": resolve(
			current,
			"packages/internal/providers/ci/runner-catalog/src",
		),
		"@hobo/bindles": resolve(
			current,
			"packages/internal/core/bindles/src/requirements.ts",
		),
		"@hobo/core/json": resolve(kernel, "json.ts"),
		"@hobo/core": resolve("kernel.ts"),
		"@hobo/core/order": resolve(kernel, "order.ts"),
		"@hobo/core/sqlite": resolve(kernel, "ports/sqlite.ts"),
	},
});
