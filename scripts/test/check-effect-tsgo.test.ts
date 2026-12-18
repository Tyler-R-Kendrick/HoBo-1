import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	isGlobalEffectInput,
	listAllEffectTsgoTargets,
	packageUsesEffect,
	readChangedFiles,
	resolveExplicitPackagePaths,
	selectEffectTsgoTargets,
	workspaceDirForPath,
} from "../checks/effect-tsgo.mts";

const FLAT_LAYOUT = 'packages:\n  - "packages/*"\n  - "packages/iac/*"\n';

function withTempWorkspace(
	run: (root: string) => void,
	layout: string = FLAT_LAYOUT,
): void {
	const dir = mkdtempSync(join(tmpdir(), "hobo-effect-tsgo-"));
	try {
		writeFileSync(join(dir, "pnpm-workspace.yaml"), layout);
		run(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

describe("check-effect-tsgo target selection", () => {
	it("fails closed when git cannot list changed files", () => {
		assert.deepEqual(
			readChangedFiles(join(tmpdir(), "no-such-repo-root"), {
				staged: false,
				base: undefined,
			}),
			{ ok: false },
		);
	});

	it("resolves both top-level and nested workspace package paths", () => {
		assert.equal(
			workspaceDirForPath("packages/internal/ci/core/src/index.ts"),
			"packages/internal/ci/core",
		);
		assert.equal(
			workspaceDirForPath(
				"packages/internal/providers/iac/alchemy/src/index.ts",
			),
			"packages/internal/providers/iac/alchemy",
		);
		assert.equal(
			workspaceDirForPath(
				"packages/internal/providers/cloud/github/src/index.ts",
			),
			"packages/internal/providers/cloud/github",
		);
		assert.equal(
			workspaceDirForPath("docs/development/agent-tooling.md"),
			undefined,
		);
	});

	it("selects only touched packages that declare Effect or Alchemy dependencies", () => {
		withTempWorkspace((root) => {
			const effectPkg = join(root, "packages", "ci");
			const plainPkg = join(root, "packages", "plain");
			const nestedAlchemyPkg = join(root, "packages", "iac", "iac-alchemy");
			mkdirSync(effectPkg, { recursive: true });
			mkdirSync(plainPkg, { recursive: true });
			mkdirSync(nestedAlchemyPkg, { recursive: true });

			writeFileSync(
				join(effectPkg, "package.json"),
				JSON.stringify({
					name: "@hobo/ci-core",
					dependencies: { effect: "4.1.4", "@alchemy.run/domain": "2.0.0" },
				}),
			);
			writeFileSync(join(effectPkg, "tsconfig.json"), "{}");

			writeFileSync(
				join(plainPkg, "package.json"),
				JSON.stringify({ name: "@hobo/plain", dependencies: { zod: "^4" } }),
			);
			writeFileSync(join(plainPkg, "tsconfig.json"), "{}");

			writeFileSync(
				join(nestedAlchemyPkg, "package.json"),
				JSON.stringify({
					name: "@hobo/iac-alchemy",
					dependencies: { alchemy: "2.0.0-beta.87" },
				}),
			);
			writeFileSync(join(nestedAlchemyPkg, "tsconfig.json"), "{}");

			assert.equal(packageUsesEffect(join(effectPkg, "package.json")), true);
			assert.equal(packageUsesEffect(join(plainPkg, "package.json")), false);

			const targets = selectEffectTsgoTargets(root, [
				"packages/ci/src/domain/CiFleet.model.ts",
				"packages/plain/src/index.ts",
				"packages/iac/iac-alchemy/src/runners/local.ts",
				"README.md",
			]);

			assert.deepEqual(targets, [
				{
					packageDir: "packages/ci",
					tsconfigPath: "packages/ci/tsconfig.json",
				},
				{
					packageDir: "packages/iac/iac-alchemy",
					tsconfigPath: "packages/iac/iac-alchemy/tsconfig.json",
				},
			]);

			assert.deepEqual(
				resolveExplicitPackagePaths(root, ["ci", "iac-alchemy", "packages/ci"]),
				["packages/ci", "packages/iac/iac-alchemy", "packages/ci"],
			);
		});
	});

	it("checks every Effect and Alchemy package when the compiler or its configuration changes", () => {
		assert.equal(isGlobalEffectInput("tsconfig.base.json"), true);
		assert.equal(isGlobalEffectInput("./tsconfig.json"), true);
		assert.equal(
			isGlobalEffectInput("packages/internal/ci/core/tsconfig.json"),
			false,
		);

		withTempWorkspace((root) => {
			const effectPkg = join(root, "packages", "ci");
			mkdirSync(effectPkg, { recursive: true });
			writeFileSync(
				join(effectPkg, "package.json"),
				JSON.stringify({
					name: "@hobo/ci-core",
					dependencies: { effect: "4.1.4" },
				}),
			);
			writeFileSync(join(effectPkg, "tsconfig.json"), "{}");

			const fromBase = selectEffectTsgoTargets(root, ["tsconfig.base.json"]);
			const all = listAllEffectTsgoTargets(root);
			assert.deepEqual(fromBase, all);
			for (const input of [
				"tools/effect-tsgo/package.json",
				"scripts/checks/effect-tsgo.mts",
			]) {
				assert.deepEqual(selectEffectTsgoTargets(root, [input]), all, input);
			}
			assert.deepEqual(fromBase, [
				{
					packageDir: "packages/ci",
					tsconfigPath: "packages/ci/tsconfig.json",
				},
			]);
		});
	});

	it("selects and resolves packages of a packages/<family>/<member> layout", () => {
		withTempWorkspace((root) => {
			const member = join(
				root,
				"packages",
				"internal",
				"providers",
				"ci",
				"vercel",
			);
			const app = join(root, "apps", "cli");
			for (const [dir, name] of [
				[member, "@hobo/ci-vercel"],
				[app, "@hobo/cli"],
			] as const) {
				mkdirSync(dir, { recursive: true });
				writeFileSync(
					join(dir, "package.json"),
					JSON.stringify({ name, dependencies: { effect: "4.1.4" } }),
				);
				writeFileSync(join(dir, "tsconfig.json"), "{}");
			}

			assert.equal(
				workspaceDirForPath(
					"packages/internal/providers/ci/vercel/src/index.ts",
					root,
				),
				"packages/internal/providers/ci/vercel",
			);
			assert.equal(
				workspaceDirForPath("packages/internal/ci/core/README.md", root),
				undefined,
			);
			assert.deepEqual(
				selectEffectTsgoTargets(root, [
					"packages/internal/providers/ci/vercel/src/index.ts",
					"apps/cli/src/main.ts",
				]).map((target) => target.packageDir),
				["apps/cli", "packages/internal/providers/ci/vercel"],
			);
			assert.deepEqual(
				resolveExplicitPackagePaths(root, ["ci-vercel", "vercel", "cli"]),
				[
					"packages/internal/providers/ci/vercel",
					"packages/internal/providers/ci/vercel",
					"apps/cli",
				],
			);
		}, 'packages:\n  - "packages/internal/*/*"\n  - "packages/internal/providers/*/*"\n  - "apps/*"\n');
	});
});
