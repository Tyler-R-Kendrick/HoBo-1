import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	buildCiNeutralImportAllowlist,
	crossPackageFolderFromRelativeImport,
	hostLayerEscapeSpecifier,
	neutralCiCrossPackageImportViolation,
} from "../lib/ci-neutral-import-boundary.mts";

const repoRoot = join(import.meta.dirname, "../..");
const ciCore = join(repoRoot, "packages/internal/ci/core");

describe("ci-neutral-import-boundary", () => {
	it("builds a transitive workspace closure for @hobo/ci-core without ci-gh-actions", () => {
		const allow = buildCiNeutralImportAllowlist(repoRoot);
		assert.ok(allow.has("@hobo/ci-core"));
		assert.ok(allow.has("@hobo/core"));
		assert.ok(allow.has("@hobo/data-eventstore-sqlite"));
		assert.equal(allow.has("@hobo/ci-gh-actions"), false);
	});

	it("resolves cross-package folders from relative specifiers", () => {
		const from = join(ciCore, "src/domain/foo.ts");
		assert.equal(
			crossPackageFolderFromRelativeImport(
				from,
				"../../../../economics/broker/src/index.js",
				repoRoot,
			),
			"packages/internal/economics/broker",
		);
		assert.equal(
			crossPackageFolderFromRelativeImport(from, "../cluster/bar.js", repoRoot),
			null,
		);
	});

	it("rejects closure and escape violations for neutral ci imports", () => {
		const allow = buildCiNeutralImportAllowlist(repoRoot);
		const from = join(ciCore, "src/domain/foo.ts");
		assert.equal(
			neutralCiCrossPackageImportViolation(
				from,
				"../../../../economics/broker/src/index.js",
				repoRoot,
				allow,
			),
			null,
		);
		assert.match(
			neutralCiCrossPackageImportViolation(
				from,
				"../../../../../../apps/cli/src/index.js",
				repoRoot,
				allow,
			) ?? "",
			/outside the @hobo\/ci-core dependency closure/u,
		);
		assert.match(
			neutralCiCrossPackageImportViolation(
				from,
				"../../../../providers/ci/gh-actions/src/index.js",
				repoRoot,
				allow,
			) ?? "",
			/forbidden host or ci-gh-actions escape/u,
		);
		assert.equal(hostLayerEscapeSpecifier("../domain/ids.js"), false);
	});
});
