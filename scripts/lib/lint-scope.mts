const AGENT_TOOL_COPIES = [
	".agent",
	".agents",
	".claude",
	".codex",
	".continue",
	".cursor",
	".gemini",
	".github/skills",
	".opencode",
	".pi",
	".roo",
	".windsurf",
];

const TOOL_STATE = [
	".impeccable",
	".optimizexp",
	".serena",
	".tools",
	".worktrees",
	"test/output",
];

const VENDORED = ["external", "tools/oxlint/anti-slop"];

const THIRD_PARTY_DATA = ["apps/ci/src/eff-long-wordlist.ts"];

const TEST_CORPORA = ["scripts/test/fixtures/fleet-vocabulary"];

const BUILD_OUTPUT_DIRECTORIES = [
	".astro",
	".hobo",
	".wasp",
	"dist",
	"node_modules",
];

const GENERATED_DIRECTORIES = ["_generated", "generated"];

const GENERATED_FILES = ["*.snap", "contracts/api.snapshot.d.ts"];

export const NOT_LINTED_PATHS: readonly string[] = [
	...AGENT_TOOL_COPIES,
	...TOOL_STATE,
	...VENDORED,
	...TEST_CORPORA,
];

export const NOT_LINTED_DIRECTORIES: readonly string[] = [
	...BUILD_OUTPUT_DIRECTORIES,
	...GENERATED_DIRECTORIES,
];

export const NOT_LINTED_FILES: readonly string[] = [
	...GENERATED_FILES,
	...THIRD_PARTY_DATA,
	"*.json",
];

export const NOT_LINTED_GLOBS: readonly string[] = [
	...NOT_LINTED_PATHS.map((path) => `${path}/**`),
	...NOT_LINTED_DIRECTORIES.map((directory) => `**/${directory}/**`),
	...NOT_LINTED_FILES.map((file) => `**/${file}`),
];

const literal = (text: string): string =>
	text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const alternatives = (items: readonly string[]): string =>
	items.map(literal).join("|");
const extensions = NOT_LINTED_FILES.filter((file) => file.startsWith("*."));
const files = NOT_LINTED_FILES.filter((file) => !file.startsWith("*."));
const NOT_LINTED = new RegExp(
	[
		`^(?:${alternatives(NOT_LINTED_PATHS)})/`,
		`(?:^|/)(?:${alternatives(NOT_LINTED_DIRECTORIES)})/`,
		`(?:${alternatives(extensions.map((file) => file.slice(1)))})$`,
		`(?:^|/)(?:${alternatives(files)})$`,
	].join("|"),
	"u",
);

export function isLinted(file: string): boolean {
	return !NOT_LINTED.test(file);
}
