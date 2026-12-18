import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	importerClosure,
	parseLockfile,
} from "../../../../scripts/lib/pnpm-lockfile.mts";
import { pinnedGitEnvironment } from "../../src/ship/pinned-git-source.js";
import {
	pnpmWorkspaceClosure,
	readRelaySource,
} from "../../src/ship/relay-source.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

function stagedCommit(): string {
	const git = (args: readonly string[]) =>
		execFileSync("git", args, {
			cwd: root,
			encoding: "utf8",
			env: {
				...process.env,
				GIT_AUTHOR_NAME: "fixture",
				GIT_AUTHOR_EMAIL: "fixture@example.invalid",
				GIT_COMMITTER_NAME: "fixture",
				GIT_COMMITTER_EMAIL: "fixture@example.invalid",
			},
		}).trim();
	return git([
		"commit-tree",
		git(["write-tree"]),
		"-p",
		git(["rev-parse", "HEAD"]),
		"-m",
		"relay source fixture",
	]);
}

describe("relay source inputs", () => {
	it("matches the repository's existing pnpm workspace dependency graph", () => {
		const lock = readFileSync(resolve(root, "pnpm-lock.yaml"), "utf8");
		const expected = [
			...importerClosure(parseLockfile(lock), [".", "apps/relay"]),
		].sort();
		expect(pnpmWorkspaceClosure(lock, [".", "apps/relay"])).toEqual(expected);
	});

	it("collects the pinned tree when invoked from inside the relay package", () => {
		const sha = stagedCommit();
		const source = readRelaySource(resolve(root, "apps/relay"), sha);
		const paths = new Set(source.files.map((file) => file.path));
		expect(source.commit).toBe(sha);
		expect(paths.has("pnpm-lock.yaml")).toBe(true);
		expect(paths.has("apps/relay/api/relay.ts")).toBe(true);
		expect(paths.has("packages/internal/core/kernel/src/index.ts")).toBe(true);
	});

	it("ignores inherited repository overrides and does not pass credentials to Git", () => {
		const sha = stagedCommit();
		const previousCommonDir = process.env.GIT_COMMON_DIR;
		const previousToken = process.env.GITHUB_TOKEN;
		try {
			process.env.GIT_COMMON_DIR = resolve(
				tmpdir(),
				`hobo-foreign-git-${randomUUID()}`,
			);
			process.env.GITHUB_TOKEN = "synthetic-github-credential";
			const env = pinnedGitEnvironment();
			expect(env.GIT_COMMON_DIR).toBeUndefined();
			expect(env.GITHUB_TOKEN).toBeUndefined();
			expect(env.GIT_ALLOW_PROTOCOL).toBe("");
			expect(readRelaySource(resolve(root, "apps/relay"), sha).commit).toBe(
				sha,
			);
		} finally {
			if (previousCommonDir === undefined) delete process.env.GIT_COMMON_DIR;
			else process.env.GIT_COMMON_DIR = previousCommonDir;
			if (previousToken === undefined) delete process.env.GITHUB_TOKEN;
			else process.env.GITHUB_TOKEN = previousToken;
		}
	});

	it("reads a workspace importer that is a submodule root from its pinned commit", () => {
		const base = mkdtempSync(join(tmpdir(), "hobo-relay-gitlink-"));
		const git = (cwd: string, args: readonly string[]) =>
			execFileSync("git", args, {
				cwd,
				encoding: "utf8",
				env: {
					...process.env,
					GIT_AUTHOR_NAME: "fixture",
					GIT_AUTHOR_EMAIL: "fixture@example.invalid",
					GIT_COMMITTER_NAME: "fixture",
					GIT_COMMITTER_EMAIL: "fixture@example.invalid",
				},
			}).trim();
		const write = (path: string, content: string) => {
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, content);
		};
		try {
			const library = join(base, "library");
			write(join(library, "package.json"), "{}\n");
			write(join(library, "src/index.ts"), "export {};\n");
			git(base, ["init", "-q", library]);
			git(library, ["add", "-A"]);
			git(library, ["commit", "-q", "-m", "library"]);
			const pin = git(library, ["rev-parse", "HEAD"]);
			const repo = join(base, "repo");
			for (const name of [
				"package.json",
				"pnpm-workspace.yaml",
				"turbo.json",
				"tsconfig.base.json",
				"tsconfig.json",
				"biome.json",
				"apps/relay/package.json",
			])
				write(join(repo, name), "{}\n");
			write(
				join(repo, "pnpm-lock.yaml"),
				"lockfileVersion: '9.0'\nimporters:\n  .:\n  apps/relay:\n    dependencies:\n      library:\n        version: link:../../vendor/library\n  vendor/library:\n",
			);
			git(base, ["init", "-q", repo]);
			git(repo, ["add", "-A"]);
			git(base, ["clone", "-q", library, join(repo, "vendor/library")]);
			git(repo, [
				"update-index",
				"--add",
				"--cacheinfo",
				`160000,${pin},vendor/library`,
			]);
			git(repo, ["commit", "-q", "-m", "superproject"]);
			const sha = git(repo, ["rev-parse", "HEAD"]);
			const paths = readRelaySource(repo, sha).files.map((file) => file.path);
			expect(paths).toContain("vendor/library/src/index.ts");
			expect(paths).toContain("vendor/library/package.json");
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	it("refuses missing or escaping workspace dependencies", () => {
		const lock =
			"lockfileVersion: '9.0'\nimporters:\n  .:\n  packages/app:\n    dependencies:\n      bad:\n        version: link:../../../outside\n";
		expect(() => pnpmWorkspaceClosure(lock, ["packages/app"])).toThrow(
			/escapes/u,
		);
		expect(() =>
			pnpmWorkspaceClosure("lockfileVersion: '9.0'\nimporters:\n  .:\n", [
				"packages/app",
			]),
		).toThrow(/missing/u);
	});
});
