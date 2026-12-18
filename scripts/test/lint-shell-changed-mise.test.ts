import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { REPO_ROOT } from "./support/pins-support.ts";

describe("lint:shell:changed mise install", () => {
	it("installs shellcheck from the lockfile so the check never rewrites mise.lock", () => {
		const dir = mkdtempSync(join(tmpdir(), "lint-shell-mise-"));
		const bin = join(dir, "bin");
		const work = join(dir, "work");
		const log = join(dir, "calls");
		try {
			spawnSync("mkdir", ["-p", bin, work]);
			writeFileSync(
				join(bin, "mise"),
				["#!/bin/sh", 'printf "%s\\n" "$*" >> "$HOBO_MISE_CALLS"', ""].join(
					"\n",
				),
				{ mode: 0o755 },
			);
			const git = (...args: string[]) =>
				spawnSync("git", args, { cwd: work, encoding: "utf8" });
			git("init", "-q");
			writeFileSync(join(work, "run.sh"), "#!/bin/sh\necho ok\n");
			git("add", "run.sh");
			const result = spawnSync(
				process.execPath,
				[
					"--no-warnings",
					join(REPO_ROOT, "scripts/checks/lint-shell-changed.mts"),
					"--staged",
				],
				{
					cwd: work,
					encoding: "utf8",
					env: {
						PATH: `${bin}:/usr/bin:/bin`,
						HOBO_MISE_CALLS: log,
					},
				},
			);
			assert.equal(result.status, 0, result.stderr);
			const installs = readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.filter((line) => line.startsWith("install"));
			assert.deepEqual(installs, ["install --locked shellcheck"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
