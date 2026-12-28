import { build } from "esbuild";
import { resolve } from "node:path";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";

const current = resolve(".current");
assert.equal(
	execFileSync("git", ["-C", current, "rev-parse", "HEAD"], {
		encoding: "utf8",
	}).trim(),
	"d8d2071c592244b41ee3292eaa1d914c41e7e07f",
);
assert.equal(
	execFileSync("git", ["-C", current, "status", "--porcelain"], {
		encoding: "utf8",
	}).trim(),
	"",
);
const kernel = resolve(current, "packages/internal/core/kernel/src");
const result = await build({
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
	metafile: true,
	plugins: [
		{
			name: "unused imports",
			setup(b) {
				b.onResolve({ filter: /^@hobo\/identity-core$/ }, (args) => ({
					path: args.path,
					external: true,
					sideEffects: false,
				}));
			},
		},
	],
	alias: {
		"@hobo/economics-pricing": resolve("pricing.ts"),
		"@hobo/economics-calculator": resolve(
			current,
			"packages/internal/economics/calculator/src/index.ts",
		),
		"@hobo/economics-dispatcher": resolve(
			current,
			"packages/internal/economics/dispatcher/src/dispatcher.ts",
		),
		"@hobo/economics-broker": resolve("broker.ts"),
		"@hobo/core/cue": resolve(kernel, "cue.ts"),
		"@hobo/core/measure": resolve(kernel, "measure.ts"),
		"@hobo/ci-core/store": resolve(
			current,
			"packages/internal/ci/core/src/usage-time.ts",
		),
		"@hobo/economics-pricing/allocation": resolve(
			current,
			"packages/internal/economics/pricing/src/allocation.ts",
		),
		"@hobo/ci-runner-catalog/runner-order": resolve(
			current,
			"packages/internal/providers/ci/runner-catalog/src/runner-order.ts",
		),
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
for (const output of Object.values(result.metafile.outputs))
	for (const entry of output.imports)
		if (
			!entry.path.startsWith("node:") &&
			![
				"yaml",
				"zod",
				"@bufbuild/protobuf",
				"@bufbuild/protobuf/wkt",
				"@bufbuild/protobuf/codegenv2",
			].includes(entry.path)
		)
			throw Error(entry.path);
