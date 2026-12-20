import { build } from "esbuild";
import { resolve } from "node:path";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";

const sdk = resolve(".sdk");
assert.equal(
	execFileSync("git", ["-C", sdk, "rev-parse", "HEAD"], {
		encoding: "utf8",
	}).trim(),
	"2a31deb2348706c6b5fbb687ec0f8469f81bc4ec",
);
assert.equal(
	execFileSync("git", ["-C", sdk, "status", "--porcelain"], {
		encoding: "utf8",
	}).trim(),
	"",
);
const kernel = resolve(sdk, "packages/internal/core/kernel/src");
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
		"@hobo/core/order": resolve(kernel, "order.ts"),
		"@hobo/core/sqlite": resolve(kernel, "ports/sqlite.ts"),
	},
});
