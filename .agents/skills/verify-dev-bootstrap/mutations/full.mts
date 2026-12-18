import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
	copyTree,
	fullSkillMutants,
	replaceUnique,
	repoPath,
} from "../../../../scripts/checks/mutation-harness.mts";

const cases: readonly (readonly [
	string,
	readonly (readonly [string, string])[],
])[] = [
	[
		"override selection",
		[
			[
				"if [[ -f \"$MISE_INSTALL_PATH\" && -x \"$MISE_INSTALL_PATH\" ]]; then",
				"if command -v mise >/dev/null 2>&1; then"
			]
		]
	],
	[
		"relative path",
		[
			[
				"if [[ \"$MISE_INSTALL_PATH\" != /* ]]; then",
				"if false; then"
			],
			[
				"if [[ \"$install_path\" != /* ]]; then",
				"if false; then"
			]
		]
	],
	[
		"installer failure",
		[
			[
				"mise_ensure_installed || return $?",
				"mise_ensure_installed"
			]
		]
	],
	[
		"missing executable",
		[
			[
				"if [[ ! -f \"$install_path\" || ! -x \"$install_path\" ]]; then",
				"if false; then"
			]
		]
	],
	[
		"existing executable",
		[
			[
				"if [[ -f \"$MISE_INSTALL_PATH\" && -x \"$MISE_INSTALL_PATH\" ]]; then",
				"if false; then"
			]
		]
	]
];

function makeScratch(root: string): void {
	mkdirSync(path.join(root, "tools"), { recursive: true });
	for (const directory of ["scripts/lib", "scripts/test/support", "tools/pins"])
		copyTree(repoPath(directory), path.join(root, directory));
	for (const relative of [
		"scripts/dev/bootstrap.sh",
		"scripts/test/dev-env-bootstrap.test.ts",
		"scripts/test/mise-install-retry.test.ts",
		"mise.toml",
		"mise.lock",
		"AGENTS.md",
		"CLAUDE.md",
	]) {
		const target = path.join(root, relative);
		mkdirSync(path.dirname(target), { recursive: true });
		cpSync(repoPath(relative), target, {
			dereference: true,
			preserveTimestamps: true,
		});
	}
}

await fullSkillMutants({
	skill: ".agents/skills/verify-dev-bootstrap",
	prefix: "hobo-dev-bootstrap-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, replacements]) => {
		const scratch = path.join(temp, "repo");
		makeScratch(scratch);
		const target = path.join(scratch, "scripts/lib/mise-path.sh");
		let changed = readFileSync(target, "utf8");
		for (const [before, after] of replacements)
			changed = replaceUnique(changed, name, before, after);
		writeFileSync(target, changed);
		return { HOBO_BOOTSTRAP_VERIFY_ROOT: scratch };
	},
	killed: (output) =>
		output.includes("AssertionError") &&
		output.includes("Model checking completed. No error has been found.") &&
		!output.includes("ERR_MODULE_NOT_FOUND"),
	report: (name, output) =>
		`${name}: expected a real-code assertion failure:\n${output}`,
	timeoutMs: 180_000,
});
