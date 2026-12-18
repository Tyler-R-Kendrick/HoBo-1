import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseMergeSegments } from "../src/conflict.js";
import { gitRepositoryEnvironment } from "../src/git-workspace.js";
import {
	createRepositories,
	type Repositories,
} from "./fixtures/repository.js";

const BASE = "one\ntwo\nthree\nfour\nfive\n";

it("uses its own repositories when called from a Git hook", async () => {
	const outer = mkdtempSync(join(tmpdir(), "hobo-agent-hook-"));
	const previousDir = process.env.GIT_DIR;
	const previousIndex = process.env.GIT_INDEX_FILE;
	let repos: Repositories | undefined;
	try {
		execFileSync("git", ["init", "--quiet", outer], {
			env: gitRepositoryEnvironment(),
		});
		process.env.GIT_DIR = join(outer, ".git");
		process.env.GIT_INDEX_FILE = join(outer, "outer-index");
		repos = createRepositories();
		const head = repos.seed({ "own.txt": "agent repository\n" });
		const workspace = repos.workspace();
		await workspace.fetch(["refs/heads/main"]);
		expect(await workspace.read(head, "own.txt")).toBe("agent repository\n");
		expect(
			execFileSync("git", ["config", "--local", "core.bare"], {
				cwd: outer,
				encoding: "utf8",
				env: gitRepositoryEnvironment(),
			}).trim(),
		).toBe("false");
	} finally {
		if (previousDir === undefined) delete process.env.GIT_DIR;
		else process.env.GIT_DIR = previousDir;
		if (previousIndex === undefined) delete process.env.GIT_INDEX_FILE;
		else process.env.GIT_INDEX_FILE = previousIndex;
		repos?.cleanup();
		rmSync(outer, { recursive: true, force: true });
	}
});

describe("git workspace (real git)", () => {
	let repos: Repositories;
	let base: string;
	beforeEach(() => {
		repos = createRepositories();
		base = repos.seed({ "a.txt": BASE, "keep.txt": "keep\n" });
	});
	afterEach(() => repos.cleanup());

	async function fetched(branches: Record<string, number>) {
		const workspace = repos.workspace();
		for (const [branch, number] of Object.entries(branches))
			repos.pull(number, branch);
		await workspace.fetch([
			"refs/heads/main",
			...Object.values(branches).map((number) => `refs/pull/${number}/head`),
		]);
		return workspace;
	}

	it("reports a clean trial merge without touching any ref", async () => {
		const ours = repos.commit("ours", { "a.txt": BASE.replace("one", "ONE") });
		const theirs = repos.commit("theirs", {
			"a.txt": BASE.replace("five", "FIVE"),
		});
		const workspace = await fetched({ ours: 1, theirs: 2 });
		const merge = await workspace.trial(ours, theirs);
		expect(merge).toMatchObject({ clean: true, files: [] });
		expect(merge.tree).toMatch(/^[a-f0-9]{40}$/);
		expect(repos.remoteRef("refs/heads/main")).toBe(base);
	});

	it("returns a text conflict as zdiff3 regions with the common base", async () => {
		const ours = repos.commit("ours", {
			"a.txt": BASE.replace("two", "TWO ours"),
		});
		const theirs = repos.commit("theirs", {
			"a.txt": BASE.replace("two", "TWO theirs"),
		});
		const workspace = await fetched({ ours: 1, theirs: 2 });
		const merge = await workspace.trial(ours, theirs);
		expect(merge.clean).toBe(false);
		expect(merge.files).toHaveLength(1);
		const [file] = merge.files;
		expect(file).toMatchObject({
			path: "a.txt",
			kind: "content",
			markerSize: 7,
			base: BASE,
			ours: BASE.replace("two", "TWO ours"),
			theirs: BASE.replace("two", "TWO theirs"),
		});
		expect(parseMergeSegments(file?.merged ?? "", 7)).toEqual([
			{ kind: "text", text: "one\n" },
			{
				kind: "conflict",
				id: 0,
				ours: "TWO ours\n",
				base: "two\n",
				theirs: "TWO theirs\n",
			},
			{ kind: "text", text: "three\nfour\nfive\n" },
		]);
	});

	it("widens the markers when the file already contains marker-like lines", async () => {
		const tricky = `${BASE}<<<<<<< looks like a marker\n=======\n`;
		repos.commit("main", { "a.txt": tricky });
		const ours = repos.commit("ours", {
			"a.txt": tricky.replace("two", "TWO ours"),
		});
		const theirs = repos.commit("theirs", {
			"a.txt": tricky.replace("two", "TWO theirs"),
		});
		const workspace = await fetched({ ours: 1, theirs: 2 });
		const [file] = (await workspace.trial(ours, theirs)).files;
		expect(file?.markerSize).toBe(8);
		const segments = parseMergeSegments(file?.merged ?? "", 8);
		expect(
			segments.filter((segment) => segment.kind === "conflict"),
		).toHaveLength(1);
		expect(segments.at(-1)).toMatchObject({
			kind: "text",
			text: expect.stringContaining("<<<<<<< looks like a marker\n=======\n"),
		});
	});

	it("marks conflicts that are not plain text as unsupported", async () => {
		const binary = new Uint8Array([0, 159, 146, 150, 0, 1]);
		repos.commit("main", { "logo.bin": binary });
		const ours = repos.commit("ours", {
			"keep.txt": "changed by ours\n",
			"logo.bin": new Uint8Array([0, 1, 2, 3]),
		});
		const theirs = repos.commit("theirs", {
			"keep.txt": null,
			"logo.bin": new Uint8Array([0, 9, 9, 9]),
		});
		const workspace = await fetched({ ours: 1, theirs: 2 });
		const merge = await workspace.trial(ours, theirs);
		expect(merge.clean).toBe(false);
		expect(
			Object.fromEntries(merge.files.map((file) => [file.path, file.kind])),
		).toEqual({ "keep.txt": "unsupported", "logo.bin": "unsupported" });
	});

	it("writes a merge commit that differs from git's own merge only at resolved paths", async () => {
		const ours = repos.commit("ours", {
			"a.txt": BASE.replace("two", "TWO ours"),
			"ours-only.txt": "from ours\n",
		});
		const theirs = repos.commit("theirs", {
			"a.txt": BASE.replace("two", "TWO theirs"),
			"theirs-only.txt": "from theirs\n",
		});
		const workspace = await fetched({ ours: 1, theirs: 2 });
		const merge = await workspace.trial(ours, theirs);
		const commit = await workspace.commit({
			tree: merge.tree,
			parents: [ours, theirs],
			files: new Map([["a.txt", BASE.replace("two", "TWO both")]]),
			message: "Merge theirs into ours\n\nHobo-Agent-Resolution: test\n",
		});
		await workspace.push(commit, "refs/heads/hobo-agent/resolve/1-test");
		const ref = "refs/heads/hobo-agent/resolve/1-test";
		expect(repos.remoteRef(ref)).toBe(commit);
		expect(repos.remoteFile(ref, "a.txt")).toBe(
			BASE.replace("two", "TWO both"),
		);
		expect(repos.remoteFile(ref, "ours-only.txt")).toBe("from ours\n");
		expect(repos.remoteFile(ref, "theirs-only.txt")).toBe("from theirs\n");
		expect(repos.git(repos.remote, "log", "-1", "--format=%P", commit)).toBe(
			`${ours} ${theirs}`,
		);
		expect(
			repos.git(repos.remote, "log", "-1", "--format=%an|%B", commit),
		).toContain("hobo-ci-agent|Merge theirs into ours");
		expect(
			repos.git(
				repos.agent,
				"diff",
				"--name-only",
				merge.tree,
				`${commit}^{tree}`,
			),
		).toBe("a.txt");
	});

	it("keeps what it fetches and what it commits, and commits the same merge to the same id", async () => {
		const ours = repos.commit("ours", {
			"a.txt": BASE.replace("two", "TWO ours"),
		});
		const theirs = repos.commit("theirs", {
			"a.txt": BASE.replace("two", "TWO theirs"),
		});
		const workspace = await fetched({ ours: 1, theirs: 2 });
		expect(
			repos.git(
				repos.agent,
				"rev-parse",
				"refs/hobo-agent/fetched/pull/1/head",
			),
		).toBe(ours);
		expect(
			repos.git(repos.agent, "rev-parse", "refs/hobo-agent/fetched/heads/main"),
		).toBe(base);
		const merge = await workspace.trial(ours, theirs);
		const input = {
			tree: merge.tree,
			parents: [ours, theirs] as const,
			files: new Map([["a.txt", BASE.replace("two", "TWO both")]]),
			message: "Merge theirs into ours\n",
		};
		const first = await workspace.commit(input);
		await new Promise((resolve) => setTimeout(resolve, 1100));
		expect(await workspace.commit(input)).toBe(first);
		const today = new Date().toISOString().slice(0, 10);
		expect(
			repos.git(
				repos.agent,
				"rev-parse",
				`refs/hobo-agent/commits/${today}/${first}`,
			),
		).toBe(first);
		expect(repos.git(repos.agent, "log", "-1", "--format=%ct", first)).toBe(
			repos.git(repos.agent, "log", "-1", "--format=%ct", theirs),
		);
	});

	it("fetches what still exists when a listed pull request is gone, and prunes what it no longer needs", async () => {
		const ours = repos.commit("ours", { "a.txt": BASE.replace("one", "ONE") });
		const workspace = await fetched({ ours: 1 });
		repos.git(
			repos.agent,
			"update-ref",
			`refs/hobo-agent/commits/2020-01-01/${ours}`,
			ours,
		);
		await workspace.fetch([
			"refs/heads/main",
			"refs/pull/1/head",
			"refs/pull/2/head",
		]);
		expect(
			repos.git(
				repos.agent,
				"rev-parse",
				"refs/hobo-agent/fetched/pull/1/head",
			),
		).toBe(ours);
		await workspace.fetch(["refs/heads/main"]);
		const refs = repos.git(
			repos.agent,
			"for-each-ref",
			"--format=%(refname)",
			"refs/hobo-agent/",
		);
		expect(refs.split("\n")).toEqual(["refs/hobo-agent/fetched/heads/main"]);
		await expect(workspace.fetch(["refs/heads/gone"])).rejects.toThrow(
			"git fetch failed",
		);
	});

	it("treats a resolved path literally, never as a glob", async () => {
		repos.commit("main", { "a[1].ts": BASE, "a1.ts": "decoy\n" });
		const ours = repos.commit("ours", {
			"a[1].ts": BASE.replace("two", "TWO ours"),
		});
		const theirs = repos.commit("theirs", {
			"a[1].ts": BASE.replace("two", "TWO theirs"),
		});
		const workspace = await fetched({ ours: 1, theirs: 2 });
		const merge = await workspace.trial(ours, theirs);
		expect(merge.files.map((entry) => entry.path)).toEqual(["a[1].ts"]);
		const commit = await workspace.commit({
			tree: merge.tree,
			parents: [ours, theirs],
			files: new Map([["a[1].ts", "resolved\n"]]),
			message: "m\n",
		});
		expect(repos.git(repos.agent, "show", `${commit}:a[1].ts`)).toBe(
			"resolved",
		);
		expect(repos.git(repos.agent, "show", `${commit}:a1.ts`)).toBe("decoy");
	});

	it("fast-forwards a pull request branch and refuses to rewrite one", async () => {
		const ours = repos.commit("ours", {
			"a.txt": BASE.replace("two", "TWO ours"),
		});
		repos.commit("main", { "a.txt": BASE.replace("two", "TWO main") });
		const workspace = await fetched({ ours: 1 });
		const main = repos.remoteRef("refs/heads/main");
		const merge = await workspace.trial(ours, main);
		const commit = await workspace.commit({
			tree: merge.tree,
			parents: [ours, main],
			files: new Map([["a.txt", BASE.replace("two", "TWO merged")]]),
			message: "Merge main into ours\n",
		});
		await workspace.push(commit, "refs/heads/ours");
		expect(repos.remoteRef("refs/heads/ours")).toBe(commit);
		await expect(workspace.push(ours, "refs/heads/ours")).rejects.toThrow(
			"git push failed",
		);
		const unrelated = await workspace.commit({
			tree: merge.tree,
			parents: [main, main],
			files: new Map(),
			message: "not a descendant of ours\n",
		});
		await expect(workspace.push(unrelated, "refs/heads/ours")).rejects.toThrow(
			"git push failed",
		);
		expect(repos.remoteRef("refs/heads/ours")).toBe(commit);
	});

	it.each([
		"refs/heads/gh-readonly-queue/main/pr-1-abc",
		"refs/heads/mergify/merge-queue/0123456789",
		"refs/heads/gtmq_abc",
		"refs/tags/v1",
		"refs/heads/../main",
		"main",
		"refs/heads/a b",
	])("refuses to push to %s", async (ref) => {
		const workspace = await fetched({});
		await expect(workspace.push(base, ref)).rejects.toThrow("refused git ref");
	});

	it("refuses refs and object ids that could be read as options", async () => {
		const workspace = await fetched({});
		await expect(workspace.fetch(["--upload-pack=evil"])).rejects.toThrow(
			"refused git ref",
		);
		await expect(workspace.trial("--help", base)).rejects.toThrow(
			"invalid git object id",
		);
		await expect(
			workspace.commit({
				tree: base,
				parents: [base, base],
				files: new Map([["missing.txt", "x"]]),
				message: "m",
			}),
		).rejects.toThrow("not a file in the merged tree");
	});
});
