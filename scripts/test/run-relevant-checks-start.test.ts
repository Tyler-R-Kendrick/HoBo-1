import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const runner = join(root, "scripts/dev/run-relevant-checks.ts");

const scratch: string[] = [];
after(() => {
	for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "hobo-agent-check-start-"));
	scratch.push(dir);
	return dir;
}

function osBinWithoutPackageManagers(): string {
	const hide = new Set([
		"pnpm",
		"npm",
		"npx",
		"yarn",
		"yarnpkg",
		"corepack",
		"bun",
		"pnpx",
	]);
	const dest = join(tempDir(), "bin-os");
	mkdirSync(dest);
	for (const dir of ["/usr/bin", "/bin"]) {
		if (!existsSync(dir)) continue;
		for (const name of readdirSync(dir)) {
			if (hide.has(name)) continue;
			const to = join(dest, name);
			if (existsSync(to)) continue;
			try {
				symlinkSync(join(dir, name), to);
			} catch {}
		}
	}
	return dest;
}

const nodeBin = join(tempDir(), "bin");
mkdirSync(nodeBin);
symlinkSync(process.execPath, join(nodeBin, "node"));
const env = {
	HOME: tempDir(),
	PATH: [nodeBin, osBinWithoutPackageManagers()].join(":"),
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_AUTHOR_NAME: "fixture",
	GIT_AUTHOR_EMAIL: "fixture@example.invalid",
	GIT_COMMITTER_NAME: "fixture",
	GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};

function git(cwd: string, args: string[]) {
	const result = spawnSync("git", args, { cwd, encoding: "utf8", env });
	assert.equal(result.status, 0, result.stderr);
}

function write(dir: string, file: string, text: string) {
	mkdirSync(dirname(join(dir, file)), { recursive: true });
	writeFileSync(join(dir, file), text);
}

function runChecks(cwd: string, ...flags: string[]) {
	return spawnSync(process.execPath, [runner, "--staged", ...flags], {
		cwd,
		encoding: "utf8",
		env,
	});
}

describe("agent:check when a check cannot start", () => {
	it("says which check could not start and why", () => {
		const repo = tempDir();
		git(repo, ["init", "--quiet"]);
		write(repo, "package.json", "{}\n");
		write(repo, "docs/note.md", "# note\n");
		git(repo, ["add", "."]);
		const result = runChecks(repo);
		assert.notEqual(result.status, 0, result.stdout + result.stderr);
		assert.match(
			result.stderr,
			/fail {2}pnpm run install:check — could not start pnpm: .*ENOENT/u,
		);
	});

	it("refuses an exec it cannot run without pnpm, without crashing", () => {
		const repo = tempDir();
		git(repo, ["init", "--quiet"]);
		write(repo, "package.json", "{}\n");
		git(repo, ["add", "."]);
		git(repo, ["commit", "--quiet", "--no-verify", "-m", "fixture"]);
		write(repo, "scripts/a.ts", "export const a = 1;\n");
		git(repo, ["add", "."]);
		const explained = runChecks(repo, "--explain");
		assert.equal(explained.status, 0, explained.stderr);
		const names = [...explained.stdout.matchAll(/^- pnpm run (\S+)/gmu)].map(
			(match) => match[1] ?? "",
		);
		assert.match(explained.stdout, /^- pnpm exec turbo run typecheck:root/mu);
		const scripts = Object.fromEntries(names.map((name) => [name, "true"]));
		write(repo, "package.json", JSON.stringify({ scripts }));
		mkdirSync(join(repo, "scripts", "dev"), { recursive: true });
		copyFileSync(
			join(root, "scripts/dev/run-script.mts"),
			join(repo, "scripts/dev/run-script.mts"),
		);
		const result = runChecks(repo);
		assert.equal(result.status, 1, result.stdout + result.stderr);
		assert.match(
			result.stderr,
			/fail {2}pnpm exec turbo run typecheck:root .*node_modules\/\.bin\/turbo is not installed/u,
		);
		assert.doesNotMatch(result.stderr, /^\s+at /mu);
	});
});
