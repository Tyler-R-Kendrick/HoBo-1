import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { publishSeed, seedFiles } from "../ci/lint-cache-seed.mts";
import { toolProject } from "../ci/locked-tools.mts";
import {
	type LintEngine,
	runEngine,
	workingTreeContentIds,
} from "../lib/lint-cache.mts";
import { LINT_SEED_REF, seedLintCache } from "../lib/lint-seed.mts";
import { parseLockfile } from "../lib/pnpm-lockfile.mts";

const scratch: string[] = [];

it("limits cache publishing credentials to trusted main pushes", () => {
	const workflow = readFileSync(".github/workflows/hobo-ci.yml", "utf8");
	const validation = workflow
		.split("  validate:\n")[1]
		?.split("  relay-lint-cache-seed:\n")[0];
	const relay = workflow
		.split("  relay-lint-cache-seed:\n")[1]
		?.split("  lint-cache-seed:\n")[0];
	const publisher = workflow
		.split("  lint-cache-seed:\n")[1]
		?.split("  validation-probe:\n")[0];
	assert.ok(validation && relay && publisher);
	assert.match(validation, /contents: read/u);
	assert.doesNotMatch(validation, /contents: write/u);
	assert.match(
		relay,
		/github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'/u,
	);
	assert.match(publisher, /needs\.relay-lint-cache-seed\.result == 'success'/u);
	assert.match(publisher, /contents: write/u);
});

it("selects only locked root lint tools and retains the exact registry records", () => {
	const source = readFileSync("pnpm-lock.yaml", "utf8");
	const root = parseLockfile(source);
	const { manifest, lockfile } = toolProject(source, "lint");
	const fixture = toolProject(source, "examples");
	const fixtureLock = parseLockfile(fixture.lockfile);
	const expectedLoader = new Map(root.importers.get(".")?.deps).get(
		"oxc-transform",
	);
	assert.deepEqual(fixtureLock.importers.get(".")?.deps, [
		["oxc-transform", expectedLoader],
	]);
	assert.deepEqual(JSON.parse(fixture.manifest).devDependencies, {
		"oxc-transform": expectedLoader,
	});
	assert.deepEqual(fixtureLock.packages, root.packages);
	assert.deepEqual(fixtureLock.snapshots, root.snapshots);
	const seed = parseLockfile(lockfile);
	const versions = new Map(root.importers.get(".")?.deps);
	const names = ["@biomejs/biome", "@oxlint/plugins", "oxlint"];
	const expected = names.map((name) => [name, versions.get(name)]);
	assert.deepEqual(seed.importers.get(".")?.deps, expected);
	assert.deepEqual(JSON.parse(manifest), {
		private: true,
		devDependencies: Object.fromEntries(expected),
	});
	assert.deepEqual(seed.packages, root.packages);
	assert.deepEqual(seed.snapshots, root.snapshots);
	assert.throws(
		() => toolProject(source.replace("      oxlint:", "      absent:"), "lint"),
		/oxlint/u,
	);
});

after(() => {
	for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

const fixtureEnv = {
	...process.env,
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_AUTHOR_NAME: "fixture",
	GIT_AUTHOR_EMAIL: "fixture@example.invalid",
	GIT_COMMITTER_NAME: "fixture",
	GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};

function git(cwd: string, args: string[], input?: string): string {
	const result = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		env: fixtureEnv,
		input,
	});
	assert.equal(result.status, 0, result.stderr);
	return result.stdout.trim();
}

function temporary(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	scratch.push(dir);
	return dir;
}

const FAKE_LINTER = `
const fs = require("node:fs");
const files = process.argv.slice(2);
fs.appendFileSync("calls.log", files.join(",") + "\\n");
const needle = fs.readFileSync("linter.config", "utf8").trim();
let problems = 0;
for (const file of files) {
	if (fs.readFileSync(file, "utf8").includes(needle)) {
		problems += 1;
		console.log(file + ":1:1: contains " + needle);
	}
}
if (problems > 0) { console.log(problems + " problems"); process.exit(1); }
`;

function repo(): string {
	const dir = temporary("hobo-lint-seed-");
	git(dir, ["init", "--quiet"]);
	writeFileSync(join(dir, "fake-linter.cjs"), FAKE_LINTER);
	writeFileSync(join(dir, "linter.config"), "BAD\n");
	writeFileSync(join(dir, ".gitignore"), "calls.log\n");
	writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
	writeFileSync(join(dir, "b.ts"), "export const b = 'BAD';\n");
	git(dir, ["add", "."]);
	git(dir, ["commit", "--quiet", "--no-verify", "-m", "base"]);
	return dir;
}

const engine: LintEngine = {
	name: "fake",
	fingerprintFiles: ["linter.config", "fake-linter.cjs"],
	selects: (file) => file.endsWith(".ts"),
	crossFile: false,
	shards: 1,
	command: (files) => [process.execPath, "fake-linter.cjs", ...files],
	findingsByFile: (output) => {
		const findings = new Map<string, string>();
		for (const line of output.split("\n")) {
			const file = /^(.+?):\d+:\d+: /u.exec(line)?.[1];
			if (file !== undefined) findings.set(file, `${line}\n`);
		}
		return findings;
	},
	completed: (status, output) =>
		status === 0 || (status === 1 && /^\d+ problems$/mu.test(output)),
};

async function lint(root: string, cacheDir: string) {
	const contentIds = await workingTreeContentIds(root);
	return runEngine(engine, {
		root,
		candidates: [...contentIds.keys()].sort(),
		contentIds,
		cacheDir,
		prune: true,
	});
}

function publishLocally(root: string, cacheDir: string): void {
	const entries = [...seedFiles(cacheDir)].map(([name, bytes]) => {
		const blob = git(root, ["hash-object", "-w", "--stdin"], bytes.toString());
		return `100644 blob ${blob}\t${name}`;
	});
	const tree = git(root, ["mktree"], `${entries.join("\n")}\n`);
	const commit = git(root, ["commit-tree", tree, "-m", "seed"]);
	git(root, ["update-ref", LINT_SEED_REF, commit]);
}

describe("lint cache seed", () => {
	it("fills an empty cache from the seed ref, so nothing is linted", async () => {
		const root = repo();
		const warm = temporary("hobo-lint-seed-cache-");
		await lint(root, warm);
		publishLocally(root, warm);
		rmSync(join(root, "calls.log"));

		const cold = temporary("hobo-lint-seed-cache-");
		assert.deepEqual(seedLintCache(root, cold, [engine], { fetch: false }), [
			"fake",
		]);
		const run = await lint(root, cold);
		assert.equal(run.linted, 0);
		assert.deepEqual(run.flagged, ["b.ts"]);
		assert.equal(existsSync(join(root, "calls.log")), false);
		assert.deepEqual(seedLintCache(root, cold, [engine], { fetch: false }), []);
	});

	it("ignores a seed made under another configuration", async () => {
		const root = repo();
		const warm = temporary("hobo-lint-seed-cache-");
		await lint(root, warm);
		publishLocally(root, warm);
		writeFileSync(join(root, "linter.config"), "OTHER\n");
		const cold = temporary("hobo-lint-seed-cache-");
		assert.deepEqual(seedLintCache(root, cold, [engine], { fetch: false }), []);
		assert.equal((await lint(root, cold)).linted, 2);
	});

	it("fetches the seed ref from the remote when the clone lacks it", async () => {
		const upstream = repo();
		const warm = temporary("hobo-lint-seed-cache-");
		await lint(upstream, warm);
		publishLocally(upstream, warm);
		const clone = temporary("hobo-lint-seed-clone-");
		git(clone, ["clone", "--quiet", upstream, "."]);
		const cold = temporary("hobo-lint-seed-cache-");
		assert.deepEqual(seedLintCache(clone, cold, [engine]), ["fake"]);
		assert.equal((await lint(clone, cold)).linted, 0);
	});
});

describe("lint cache seed publication", () => {
	it("writes each cache file as a blob, one tree and the seed ref", async () => {
		const calls: { method: string; url: string; body: unknown }[] = [];
		const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
			const body = init?.body ? JSON.parse(String(init.body)) : undefined;
			calls.push({ method: init?.method ?? "GET", url: String(url), body });
			const status = init?.method === "PATCH" ? 200 : 201;
			return new Response(JSON.stringify({ sha: `sha${calls.length}` }), {
				status,
			});
		}) as typeof fetch;
		const commit = await publishSeed({
			apiUrl: "https://api.example.invalid",
			repository: "owner/name",
			token: "fixture",
			fetch: fakeFetch,
			source: "abc123",
			files: new Map([
				["biome.cache", Buffer.from("fp\nx.ts\tid")],
				["slop.cache", Buffer.from("fp\ny.ts\tid")],
			]),
		});
		assert.equal(commit, "sha4");
		assert.deepEqual(
			calls.map(
				({ method, url }) => `${method} ${url.replace(/^.*\/git\//u, "")}`,
			),
			[
				"POST blobs",
				"POST blobs",
				"POST trees",
				"POST commits",
				"PATCH refs/hobo/lint-cache",
			],
		);
		const [blob, , tree] = calls.map(({ body }) => body);
		assert.deepEqual(blob, {
			content: Buffer.from("fp\nx.ts\tid").toString("base64"),
			encoding: "base64",
		});
		assert.deepEqual(tree, {
			tree: [
				{ path: "biome.cache", mode: "100644", type: "blob", sha: "sha1" },
				{ path: "slop.cache", mode: "100644", type: "blob", sha: "sha2" },
			],
		});
	});
});
