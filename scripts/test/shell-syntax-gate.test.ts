import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..", "..");

const PINNED_SHELL_SCRIPTS = [
	"packages/internal/providers/ci/gh-actions/deploy/ci-runner/build.sh",
] as const;

function bashSyntaxOk(path: string): boolean {
	const result = spawnSync("bash", ["-n", path], { encoding: "utf8" });
	return result.status === 0;
}

function shellcheckViaMiseOk(path: string): boolean {
	if (spawnSync("mise", ["--version"], { encoding: "utf8" }).status !== 0) {
		return true;
	}
	spawnSync("mise", ["trust", "./mise.toml"], { cwd: root });
	if (
		spawnSync("mise", ["install", "shellcheck"], { cwd: root }).status !== 0
	) {
		return false;
	}
	const result = spawnSync("mise", ["exec", "--", "shellcheck", "-x", path], {
		cwd: root,
		encoding: "utf8",
	});
	return result.status === 0;
}

describe("pinned shell scripts (bash -n)", () => {
	for (const rel of PINNED_SHELL_SCRIPTS) {
		it(`${rel} passes bash -n`, () => {
			const path = join(root, rel);
			expect(existsSync(path)).toBe(true);
			expect(bashSyntaxOk(path)).toBe(true);
		});
	}
});

describe("pinned shell scripts (shellcheck via mise)", () => {
	for (const rel of PINNED_SHELL_SCRIPTS) {
		it(`${rel} passes mise exec shellcheck when mise is available`, () => {
			const path = join(root, rel);
			expect(existsSync(path)).toBe(true);
			expect(shellcheckViaMiseOk(path)).toBe(true);
		});
	}
});
