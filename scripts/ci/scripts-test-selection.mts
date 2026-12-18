import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { posix } from "node:path";
import process from "node:process";
import {
	isManualVerificationTest,
	isWorkspaceModelInput,
} from "../lib/manual-verification-tests.mts";
import { readStdin } from "../lib/read-stdin.mts";
import { createWalker, type Repo } from "./dependent-tests.mts";
import { readWorkspaces, type Workspace } from "./job-scope.mts";

export const SCRIPTS_TEST = /^scripts\/test\/[^/]+\.test\.ts$/u;
export const SCRIPTS_TEST_SHARDS = 4;

export const WHOLE_SUITE_INPUTS: readonly string[] = [
	"package.json",
	"pnpm-lock.yaml",
	"pnpm-workspace.yaml",
	".npmrc",
	"tsconfig.json",
	"tsconfig.*.json",
	"turbo.json",
	"mise.toml",
	"mise.lock",
	"vitest.config.*",
	"test/setup/**",
	"scripts/test/support/**",
	"scripts/ci/lanes/scripts-tests.*",
	"scripts/ci/lanes/lib/**",
];

export const WHOLE_SUITE_ENTRIES: readonly string[] = [
	"vitest.config.ts",
	"scripts/dev/run-tests.ts",
	"scripts/ci/scripts-test-imports.mts",
	"scripts/ci/scripts-test-selection.mts",
];

export const UNTRACED_ROOTS: readonly string[] = ["scripts/test/", ".github/"];

export const RELEASE_CONTRACT_LANE = "scripts/ci/lanes/release-contract.json";

export const RELEASE_CONTRACT_TESTS: readonly string[] = [
	"scripts/test/release-contract-vitest-scope.test.ts",
	"scripts/test/release-git-tag.test.ts",
	"scripts/test/release-oci-affected.test.ts",
	"scripts/test/release-oci-attest-contract.test.ts",
	"scripts/test/release-oci-image-contract.test.ts",
	"scripts/test/release-pages-stale.test.ts",
	"scripts/test/release-relevant-push.test.ts",
	"scripts/test/release-sparse-cone.test.ts",
	"scripts/test/release-version.test.ts",
	"scripts/test/stage-release-oci-app.test.ts",
	"scripts/test/stage-sdk-artifacts.test.ts",
	"scripts/test/build-release-site-prebuild.test.ts",
	"scripts/test/build-release-browser-wit-on-runner.test.ts",
	"scripts/test/nbgv-release-version.test.ts",
	"scripts/test/nbgv-toolchain.test.ts",
	"scripts/test/release-freight.test.ts",
	"scripts/test/release-freight-cli.test.ts",
	"scripts/test/deploy-site.test.ts",
	"scripts/test/verify-cli-sdk-artifacts.test.ts",
];

export type ScriptsTestSelection =
	| Readonly<{ mode: "all"; reason: string }>
	| Readonly<{
			mode: "affected";
			tests: readonly string[];
			reasons: ReadonlyMap<string, string>;
	  }>;

type References = Readonly<{
	files: readonly string[];
	dirs: readonly string[];
	globs: readonly string[];
}>;

type Inputs = Readonly<{
	files: ReadonlySet<string>;
	dirs: readonly string[];
	globs: readonly string[];
}>;

const CODE = /\.(?:[cm]?[jt]s|[jt]sx)$/u;
const SHELL = /\.(?:sh|bash)$/u;
const STRING = /(["'`])((?:\\.|(?!\1)[^\\\n])*)\1/gu;
const INTERPOLATION = /\$\{[^}]*\}/u;
const PATH_CALL = /\b(?:join|resolve|URL)\(([^()]*)\)/gu;
const SHELL_PATH = /(?:\.{1,2}\/)?[\w@.-]+(?:\/[\w@.*-]+)+/gu;
const GLOB_TEXT = /^[\w@.\-/*{},]+$/u;
const ONLY_DOTS = /^(?:\.{1,2}\/?)+$/u;
const LINE_COMMENT = /^[ \t]*\/\/.*$/gmu;
const BLOCK_COMMENT = /^[ \t]*\/\*[\s\S]*?\*\//gmu;

function pathLiterals(text: string): string[] {
	const found: string[] = [];
	for (const [, , body = ""] of text.matchAll(STRING))
		for (const segment of body.split(INTERPOLATION))
			if (segment.includes("/")) found.push(segment);
	for (const [, args = ""] of text.matchAll(PATH_CALL)) {
		let run: string[] = [];
		const flush = () => {
			if (run.length > 0) found.push(run.join("/"));
			run = [];
		};
		for (const arg of args.split(",")) {
			const literal = /^\s*(["'`])([^"'`$]*)\1\s*$/u.exec(arg)?.[2];
			if (literal === undefined) flush();
			else run.push(literal);
		}
		flush();
	}
	return found;
}

export function createScriptsTestGraph(repo: Repo) {
	const walker = createWalker(repo);
	const dirs = new Set<string>();
	for (const file of repo.files)
		for (let dir = posix.dirname(file); dir !== "."; dir = posix.dirname(dir))
			dirs.add(dir);
	const cache = new Map<string, References>();

	const holdsWorkspaces = (dir: string) =>
		repo.workspaces.some((ws) => ws.dir.startsWith(`${dir}/`));

	function staticPrefix(glob: string): string {
		const segments = glob.split("/");
		const wild = segments.findIndex((segment) => /[*{]/u.test(segment));
		return segments.slice(0, wild).join("/");
	}

	function addDirectory(dir: string, into: Sets) {
		if (!holdsWorkspaces(dir)) into.dirs.add(dir);
		else into.globs.add(`${dir}/*`).add(`${dir}/**/package.json`);
	}

	const byName = new Map(repo.workspaces.map((ws) => [ws.name, ws]));
	function addWorkspace(name: string, into: Sets, seen = new Set<string>()) {
		const ws = byName.get(name);
		if (ws === undefined || seen.has(ws.dir)) return;
		seen.add(ws.dir);
		into.dirs.add(ws.dir);
		for (const dependency of ws.dependencies)
			addWorkspace(dependency, into, seen);
	}

	function resolveCandidate(from: string, candidate: string, into: Sets) {
		if (byName.has(candidate)) {
			if (SCRIPTS_TEST.test(from)) addWorkspace(candidate, into);
			return;
		}
		const trimmed = candidate.trim().replace(/^\/+/u, "");
		if (trimmed === "" || /\s/u.test(trimmed) || ONLY_DOTS.test(trimmed))
			return;
		for (const base of [".", posix.dirname(from)]) {
			const path = posix
				.normalize(posix.join(base, trimmed))
				.replace(/\/$/u, "");
			if (path === "." || path.startsWith("../")) continue;
			if (/[*{]/u.test(path)) {
				const prefix = staticPrefix(path);
				if (GLOB_TEXT.test(path) && prefix !== "" && dirs.has(prefix))
					into.globs.add(path);
			} else if (repo.files.has(path)) into.files.add(path);
			else if (dirs.has(path)) addDirectory(path, into);
		}
	}

	function references(file: string): References {
		const cached = cache.get(file);
		if (cached) return cached;
		const into: Sets = { files: new Set(), dirs: new Set(), globs: new Set() };
		const source = repo.read(file) ?? "";
		const owner = walker.ownerOf(file);
		if (CODE.test(file)) {
			const edges = walker.edges(file);
			for (const path of [...edges.files, ...(edges.named ?? [])])
				into.files.add(path);
			for (const dir of edges.dirs) if (dir !== ".") addDirectory(dir, into);
			if (
				owner === undefined &&
				file !== "scripts/lib/manual-verification-tests.mts"
			)
				for (const literal of pathLiterals(
					source.replace(BLOCK_COMMENT, "").replace(LINE_COMMENT, ""),
				))
					resolveCandidate(file, literal, into);
		} else if (SHELL.test(file))
			for (const [token] of source.matchAll(SHELL_PATH))
				resolveCandidate(file, token, into);
		if (owner)
			for (const name of ["package.json", "tsconfig.json"])
				if (repo.files.has(`${owner.dir}/${name}`))
					into.files.add(`${owner.dir}/${name}`);
		const result = {
			files: [...into.files],
			dirs: [...into.dirs],
			globs: [...into.globs],
		};
		cache.set(file, result);
		return result;
	}

	function inputs(entry: string): Inputs {
		const files = new Set<string>();
		const dirSet = new Set<string>();
		const globs = new Set<string>();
		const queue = [entry];
		for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
			if (files.has(file)) continue;
			files.add(file);
			if (!CODE.test(file) && !SHELL.test(file)) continue;
			const next = references(file);
			for (const dir of next.dirs) dirSet.add(dir);
			for (const glob of next.globs) globs.add(glob);
			queue.push(...next.files.filter((path) => !files.has(path)));
		}
		return { files, dirs: [...dirSet], globs: [...globs] };
	}

	function imports(entry: string): ReadonlySet<string> {
		const files = new Set<string>();
		const queue = [entry];
		for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
			if (files.has(file)) continue;
			files.add(file);
			if (walker.ownerOf(file) === undefined)
				queue.push(...walker.edges(file).files);
		}
		return files;
	}

	return { inputs, imports, references };
}

type Sets = { files: Set<string>; dirs: Set<string>; globs: Set<string> };

export function covers(inputs: Inputs, path: string): boolean {
	return (
		inputs.files.has(path) ||
		inputs.dirs.some((dir) => path.startsWith(`${dir}/`)) ||
		inputs.globs.some((glob) => posix.matchesGlob(path, glob))
	);
}

export function scriptsTests(repo: Repo, promotion = false): string[] {
	return [...repo.files]
		.filter(
			(path) =>
				SCRIPTS_TEST.test(path) &&
				(!promotion || !isManualVerificationTest(path)),
		)
		.sort();
}

function releaseContractPaths(repo: Repo): readonly string[] {
	const text = repo.read(RELEASE_CONTRACT_LANE);
	if (text === undefined) return [];
	const parsed: { paths?: readonly string[] } = JSON.parse(text);
	return parsed.paths ?? [];
}

export function selectScriptsTests(
	changedPaths: readonly string[],
	repo: Repo,
	promotion = false,
): ScriptsTestSelection {
	const changed = [
		...new Set(changedPaths.map((path) => path.trim()).filter(Boolean)),
	];
	const infrastructure = changed.find((path) =>
		WHOLE_SUITE_INPUTS.some((glob) => posix.matchesGlob(path, glob)),
	);
	if (infrastructure !== undefined)
		return {
			mode: "all",
			reason: `${infrastructure} is shared scripts-test infrastructure`,
		};
	const graph = createScriptsTestGraph(repo);
	const modelInputs = new Map<string, string>();
	for (const path of changed) {
		const owner = repo.workspaces.find((candidate) =>
			path.startsWith(`${candidate.dir}/`),
		);
		if (owner && isWorkspaceModelInput(path, owner.dir))
			modelInputs.set(path, `${owner.dir}/model`);
	}
	const runner = new Set<string>();
	for (const entry of WHOLE_SUITE_ENTRIES)
		if (repo.files.has(entry))
			for (const file of graph.imports(entry)) runner.add(file);
	const runnerInput = changed.find((path) => runner.has(path));
	if (runnerInput !== undefined)
		return {
			mode: "all",
			reason: `${runnerInput} feeds the scripts-test runner or its selection`,
		};
	const tests = scriptsTests(repo, promotion);
	const reasons = new Map<string, string>();
	const traced = new Set<string>();
	for (const path of changed)
		if (SCRIPTS_TEST.test(path) && repo.files.has(path)) {
			traced.add(path);
			if (!promotion || !isManualVerificationTest(path))
				reasons.set(path, "changed");
		}
	for (const test of tests) {
		const inputs = graph.inputs(test);
		for (const path of changed) {
			const modelDir = modelInputs.get(path);
			const selected =
				modelDir !== undefined
					? inputs.files.has(path) ||
						inputs.dirs.includes(modelDir) ||
						inputs.globs.some((glob) => posix.matchesGlob(path, glob))
					: path === ".github/workflows/actions.lock"
						? inputs.files.has(path)
						: covers(inputs, path);
			if (!selected) continue;
			traced.add(path);
			if (!reasons.has(test)) reasons.set(test, `reads ${path}`);
		}
	}
	const releasePaths = releaseContractPaths(repo);
	const release = changed.find((path) =>
		releasePaths.some((glob) => posix.matchesGlob(path, glob)),
	);
	if (release !== undefined)
		for (const test of RELEASE_CONTRACT_TESTS)
			if (
				repo.files.has(test) &&
				(!promotion || !isManualVerificationTest(test)) &&
				!reasons.has(test)
			)
				reasons.set(test, `release-contract path ${release}`);
	const untraced = changed.find(
		(path) =>
			path !== ".github/workflows/actions.lock" &&
			!traced.has(path) &&
			!(promotion && isManualVerificationTest(path)) &&
			UNTRACED_ROOTS.some((root) => path.startsWith(root)),
	);
	if (untraced !== undefined)
		return {
			mode: "all",
			reason: `no scripts test traces ${untraced}, which tests read by path`,
		};
	return {
		mode: "affected",
		tests: [...reasons.keys()].sort(),
		reasons,
	};
}

export function shardCount(selected: number, total: number): number {
	if (selected === 0) return 0;
	return Math.min(
		SCRIPTS_TEST_SHARDS,
		Math.max(
			1,
			Math.ceil((selected * SCRIPTS_TEST_SHARDS) / Math.max(1, total)),
		),
	);
}

export function readScriptsRepo(): Repo {
	const listed = spawnSync("git", ["ls-files", "-z"], {
		encoding: "utf8",
		maxBuffer: 256 * 1024 * 1024,
	});
	if (listed.status !== 0)
		throw new Error("scripts-test-selection: git ls-files failed");
	let workspaces: Workspace[] = [];
	try {
		workspaces = readWorkspaces();
	} catch {
		workspaces = [];
	}
	return {
		files: new Set(listed.stdout.split("\0").filter((path) => path !== "")),
		read: (path) => {
			try {
				return readFileSync(path, "utf8");
			} catch {
				return undefined;
			}
		},
		workspaces,
	};
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const args = process.argv.slice(2);
	const listOut = args
		.find((arg) => arg.startsWith("--list="))
		?.slice("--list=".length);
	const repo = readScriptsRepo();
	const promotion = args.includes("--promotion");
	const selection = selectScriptsTests(
		readStdin().split("\n"),
		repo,
		promotion,
	);
	const total = scriptsTests(repo, promotion).length;
	if (selection.mode === "all") {
		console.error(`scripts tests: all ${total} (${selection.reason})`);
		console.log(
			`shards=[${Array.from({ length: SCRIPTS_TEST_SHARDS }, (_, i) => i).join(", ")}]`,
		);
		process.exit(0);
	}
	const count = shardCount(selection.tests.length, total);
	for (const test of selection.tests)
		console.error(`  ${test}: ${selection.reasons.get(test)}`);
	console.error(
		`scripts tests: ${selection.tests.length} of ${total} affected, ${count} shard(s)`,
	);
	if (listOut !== undefined)
		writeFileSync(listOut, selection.tests.map((test) => `${test}\n`).join(""));
	if (count === 0) process.exit(78);
	console.log(
		`shards=[${Array.from({ length: count }, (_, i) => i).join(", ")}]`,
	);
}
