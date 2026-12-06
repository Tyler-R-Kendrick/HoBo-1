import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { posix, relative, resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

export type ScriptsTestScopePlan = Readonly<{
	needed: boolean;
	files: readonly string[];
	shards: readonly number[];
	reason: string;
}>;

const CODE_EXT = /\.(?:[cm]?[jt]s|[jt]sx)$/u;
const STATIC_IMPORT =
	/\b(?:import|export)\s+(?:type\s+)?(?:[^'";]*?\s+from\s+)?["'](\.[^"'\n]+)["']/gu;
const DYNAMIC_IMPORT = /\bimport\s*\(\s*["'](\.[^"'\n]+)["']\s*\)/gu;
const MODULE_URL =
	/\bnew\s+URL\(\s*["'](\.[^"'\n]+)["']\s*,\s*import\.meta\.url/gu;
const SCRIPT_REF =
	/["'`]((?:scripts|test|\.github)\/[A-Za-z0-9_./-]+\.(?:[cm]?[jt]s|[jt]sx|ya?ml|sh|json|mts|cts))["'`]/gu;

const RELEVANT_PREFIX = /^(?:scripts|test|\.github)\//u;
const FULL_RUN_PATTERNS: readonly RegExp[] = [
	/^\.github\//u,
	/^package\.json$/u,
	/^pnpm-lock\.yaml$/u,
	/^pnpm-workspace\.yaml$/u,
	/^turbo\.json$/u,
	/^tsconfig[^/]*\.json$/u,
	/^oxlint\.config\.ts$/u,
	/^vitest[^/]*\.config\.ts$/u,
	/^scripts\/test\/support\//u,
	/^scripts\/dev\/run-tests\.ts$/u,
	/^scripts\/ci\/scripts-test-scope\.mts$/u,
];

function sizeShards(fileCount: number, maxShards: number): number[] {
	if (fileCount <= 0) return [];
	const boundedMax = Math.max(1, maxShards);
	let desired = 1;
	if (fileCount > 30) desired = 4;
	else if (fileCount > 12) desired = 2;
	const count = Math.min(boundedMax, desired);
	return Array.from({ length: count }, (_, index) => index);
}

function listScriptTests(rootDir: string): string[] {
	const dir = resolve(rootDir, "scripts", "test");
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((name) => name.endsWith(".test.ts"))
		.sort()
		.map((name) => `scripts/test/${name}`);
}

function resolveCandidate(
	rootDir: string,
	fromRepoPath: string,
	specifier: string,
): string | undefined {
	const base = posix
		.normalize(posix.join(posix.dirname(fromRepoPath), specifier))
		.replace(/\/+$/u, "");
	if (base.startsWith("../")) return undefined;
	const stem = base.replace(/\.(?:[cm]?js|jsx)$/u, "");
	const candidates =
		stem !== base
			? [base, `${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`]
			: [
					base,
					`${base}.ts`,
					`${base}.tsx`,
					`${base}.mts`,
					`${base}.cts`,
					`${base}.js`,
					`${base}/index.ts`,
					`${base}/index.mts`,
					`${base}/index.js`,
				];
	for (const candidate of candidates) {
		const abs = resolve(rootDir, candidate);
		try {
			if (statSync(abs).isFile()) return candidate;
		} catch {
			continue;
		}
	}
	return undefined;
}

function collectTestDependencies(
	rootDir: string,
	testFile: string,
): Set<string> {
	const deps = new Set<string>();
	const queue: string[] = [testFile];
	while (queue.length > 0) {
		const current = queue.shift();
		if (!current || deps.has(current)) continue;
		deps.add(current);
		const abs = resolve(rootDir, current);
		let source = "";
		try {
			source = readFileSync(abs, "utf8");
		} catch {
			continue;
		}
		if (CODE_EXT.test(current)) {
			for (const regex of [STATIC_IMPORT, DYNAMIC_IMPORT, MODULE_URL]) {
				regex.lastIndex = 0;
				for (const match of source.matchAll(regex)) {
					const spec = match[1];
					if (!spec) continue;
					const resolved = resolveCandidate(rootDir, current, spec);
					if (resolved && !deps.has(resolved)) queue.push(resolved);
				}
			}
		}
		SCRIPT_REF.lastIndex = 0;
		for (const match of source.matchAll(SCRIPT_REF)) {
			const literal = match[1];
			if (!literal) continue;
			const absRef = resolve(rootDir, literal);
			if (existsSync(absRef)) {
				const rel = relative(rootDir, absRef).replaceAll("\\", "/");
				if (!deps.has(rel)) {
					if (CODE_EXT.test(rel)) queue.push(rel);
					else deps.add(rel);
				}
			}
		}
	}
	return deps;
}

export function planScriptsTestScope(
	changedPaths: readonly string[],
	rootDir: string,
	maxShards = 4,
): ScriptsTestScopePlan {
	const changed = changedPaths
		.map((path) => path.trim().replace(/^\.\//u, ""))
		.filter((path) => path.length > 0);
	const allTests = listScriptTests(rootDir);
	if (allTests.length === 0) {
		return {
			needed: true,
			files: [],
			shards: sizeShards(1, maxShards),
			reason: "no scripts/test/*.test.ts files discovered",
		};
	}
	if (changed.length === 0) {
		return {
			needed: true,
			files: allTests,
			shards: sizeShards(allTests.length, maxShards),
			reason: "empty diff; running all scripts test shards",
		};
	}
	const touched = changed.some(
		(path) =>
			RELEVANT_PREFIX.test(path) ||
			FULL_RUN_PATTERNS.some((pattern) => pattern.test(path)),
	);
	if (!touched) {
		return {
			needed: false,
			files: [],
			shards: [],
			reason: "no changed path reaches scripts/, test/, or .github/",
		};
	}
	const fullTrigger = changed.find((path) =>
		FULL_RUN_PATTERNS.some((pattern) => pattern.test(path)),
	);
	if (fullTrigger) {
		return {
			needed: true,
			files: allTests,
			shards: sizeShards(allTests.length, maxShards),
			reason: `shared workflow/root input changed: ${fullTrigger}`,
		};
	}

	const changedSet = new Set(changed);
	const impacted: string[] = [];
	for (const testFile of allTests) {
		if (changedSet.has(testFile)) {
			impacted.push(testFile);
			continue;
		}
		const deps = collectTestDependencies(rootDir, testFile);
		const touchesChanged = changed.some((path) => deps.has(path));
		if (touchesChanged) {
			impacted.push(testFile);
		}
	}
	const files = impacted.length > 0 ? impacted : allTests;
	return {
		needed: true,
		files,
		shards: sizeShards(files.length, maxShards),
		reason:
			impacted.length > 0
				? `${impacted.length} of ${allTests.length} scripts test(s) impacted`
				: "changed script has no static test reverse-edge; running all scripts tests",
	};
}

function readStdinSync(): string {
	return readFileSync(0, "utf8");
}

function main(argv: readonly string[]): void {
	const shardArg = argv.find((arg) => arg.startsWith("--plan-shards="));
	const maxShards = shardArg
		? Math.max(1, Number(shardArg.slice("--plan-shards=".length)) || 4)
		: 4;
	const rootDir = process.cwd();
	const plan = planScriptsTestScope(
		readStdinSync().split("\n"),
		rootDir,
		maxShards,
	);
	if (argv.includes("--json")) {
		process.stdout.write(`${JSON.stringify(plan)}\n`);
		return;
	}
	process.stdout.write(
		`needed=${plan.needed}\nshards=${JSON.stringify(plan.shards)}\n`,
	);
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
	main(process.argv.slice(2));
}
