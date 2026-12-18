import { existsSync } from "node:fs";
import { join } from "node:path";
import {
	formatSparseCheckoutBlock,
	RELEASE_ROOT_FILES,
	TS_AUTOCODE_PNPM_PREPARE_REQUIRED,
} from "../lib/release-sparse-cone.mts";

export const S0_DIRECTORY_CONES = [
	".agents",
	".changeset",
	".claude",
	".codex",
	".cursor",
	".devcontainer",
	".githooks",
	".github",
	".hobo",
	".impeccable",
	".mise",
	".optimizexp",
	"apps",
	"deploy",
	"docs",
	"examples",
	"external",
	"packages",
	"patches",
	"scripts",
	"test",
	"tools",
] as const;

export const S0_ROOT_FILES = [
	...RELEASE_ROOT_FILES,
	".gitattributes",
	".gitignore",
	".betterleaks.toml",
	".gitmodules",
	".mcp.json",
	"AGENTS.md",
	"AUTH.md",
	"CLAUDE.md",
	"CODE_OF_CONDUCT.md",
	"CONTRIBUTING.md",
	"LICENSE",
	"PRODUCT.md",
	"README.md",
	"SECURITY.md",
	"SUPPORT.md",
	"biome.json",
	"buf.gen.yaml",
	"konsistent.json",
	"oxlint.config.ts",
	"skills-lock.json",
	"tsconfig.json",
	"vitest.config.ts",
	"vitest.coverage.config.ts",
] as const;

export const S0_FILE_PATHS = S0_ROOT_FILES;

export const S0_SPARSE_CONES = Object.freeze([
	...S0_DIRECTORY_CONES,
	...S0_FILE_PATHS,
]);

/** Paths `pnpm install` / `prepare` need after sparse S0. Pin cone files are
 * gitlinks until `pins:fetch`; the directory cone still has to cover them. */
export const S0_INSTALL_REQUIRED_PATHS = [
	"package.json",
	"pnpm-lock.yaml",
	"pnpm-workspace.yaml",
	"scripts/dev/ensure-ts-autocode-links.mts",
	...TS_AUTOCODE_PNPM_PREPARE_REQUIRED,
] as const;

export const S0_REQUIRED_PATHS = [
	".betterleaks.toml",
	".github/actions/hobo-checkout/action.yml",
	"mise.toml",
	"mise.lock",
	"tools/stage-gate/package.json",
	"scripts/dev/bootstrap-siblings.mts",
	"scripts/ci/checkout-cone.mts",
	"scripts/dev/run-relevant-checks.ts",
	"test/setup/hobo-test-homes.ts",
	"tools/pins/siblings.json",
	"turbo.json",
	...S0_INSTALL_REQUIRED_PATHS,
] as const;

export function s0SparseCones(repoRoot: string): readonly string[] {
	return Object.freeze(
		S0_SPARSE_CONES.filter(
			(path) => path !== ".githooks" || existsSync(join(repoRoot, ".githooks")),
		),
	);
}

export function s0SparsePathsBlock(
	repoRoot = join(import.meta.dirname, "..", ".."),
): string {
	return formatSparseCheckoutBlock(s0SparseCones(repoRoot));
}
