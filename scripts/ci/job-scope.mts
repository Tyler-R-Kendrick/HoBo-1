import { readFileSync, statSync } from "node:fs";
import { posix } from "node:path";
import process from "node:process";
import { readStdin } from "../lib/read-stdin.mts";
import { readWorkspaceInventory } from "../lib/workspace-packages.mts";
import { affectedLanes, cliRootFileReader } from "./affected-lanes.mts";

export type JobScope =
	| { readonly run: true; readonly reason: string }
	| { readonly run: false; readonly reason: string };

export type Workspace = Readonly<{
	dir: string;
	name: string;
	dependencies: readonly string[];
}>;

export type Tree = Readonly<{
	read: (path: string) => string | undefined;
	isFile: (path: string) => boolean;
	workspaces: readonly Workspace[];
}>;

export const CI_INPUTS: readonly RegExp[] = [
	/^\.github\/(?!workflows\/(?:pricing-ci\.yml|actions\.lock)$)/,
	/^mise\.lock$/,
	/^\.gitmodules$/,
	/^external\//,
	/^tools\/pins\//,
	/^vitest\.config\.[^/]+$/,
	/^scripts\/ci\/(job-scope|affected-lanes)\.mts$/,
	/^scripts\/test\/release-integration-job\.test\.ts$/,
	/^scripts\/lib\/read-stdin\.mts$/,
	/^packages\/internal\/providers\/ci\/gh-actions\/deploy\/ci-runner\//,
	/^scripts\/(lib\/ci-runner-contract|ci\/runner-preflight)\.mts$/,
];
const WORKFLOW_HARNESS_INPUTS: readonly RegExp[] = [
	/^\.github\/actions\/(?:ci-deps-recovery|provider-setup|provider-cache)\/action\.yml$/u,
	/^packages\/internal\/providers\/ci\/gh-actions\/deploy\/ci-runner\/(?:README\.md|deps\/publish-deps\.sh)$/u,
	/^\.github\/workflows\//u,
	/^scripts\/ci\/(?:job-scope|affected-lanes)\.mts$/u,
	/^scripts\/test\/release-integration-job\.test\.ts$/u,
	/^scripts\/lib\/read-stdin\.mts$/u,
];

export const CODE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const STATIC_IMPORT =
	/\b(?:import|export)\s+(?:type\s+)?(?:[^'";]*?\s+from\s+)?["']([^"'\n]+)["']/g;
const DYNAMIC_IMPORT = /\bimport\s*\(\s*(?:(["'])([^"'\n]+)\1\s*\))?/g;
const MODULE_URL =
	/\bnew\s+URL\(\s*["'](\.[^"'\n]*)["']\s*,\s*import\.meta\.url/g;

export function candidates(base: string): string[] {
	const stem = base.replace(/\.(?:[cm]?js|jsx)$/, "");
	if (stem !== base)
		return [base, `${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`];
	return [
		base,
		`${base}.ts`,
		`${base}.tsx`,
		`${base}.mts`,
		`${base}.js`,
		`${base}/index.ts`,
		`${base}/index.js`,
	];
}

export function workspaceDistSource(
	path: string,
	workspace: Workspace,
	tree: Tree,
): string | undefined {
	const dist = `${workspace.dir}/dist/`;
	if (!path.startsWith(dist)) return undefined;
	const source = `${workspace.dir}/src/${path.slice(dist.length)}`;
	return candidates(source).find((candidate) => tree.isFile(candidate));
}

export function packageName(specifier: string): string {
	const parts = specifier.split("/");
	return specifier.startsWith("@")
		? parts.slice(0, 2).join("/")
		: (parts[0] ?? "");
}

export function literalSpecifiers(source: string): string[] {
	return [
		...[...source.matchAll(STATIC_IMPORT)].map((match) => match[1]),
		...[...source.matchAll(MODULE_URL)].map((match) => match[1]),
		...[...source.matchAll(DYNAMIC_IMPORT)].map((match) => match[2]),
	].filter((specifier): specifier is string => Boolean(specifier));
}

const FLEET_TEST = "apps/cli/test/cd-runner-fleet-delivery.test.ts";
const YARD_LOADER = "apps/cli/src/cd-production-yard.ts";
const DELIVERY_IMPORTS = new Map([
	[YARD_LOADER, "import(url.href)"],
	["apps/cli/src/cd-delivery-module.ts", "import(url)"],
	[
		"apps/cli/src/typescript-module-import.ts",
		"import(`${pathToFileURL(path).href}?hobo-import=${generation}`)",
	],
]);

function deliveryFixtures(
	entries: readonly string[],
	tree: Tree,
): string[] | undefined {
	if (
		!entries.includes("scripts/ci/lanes/release-integration.scope.sh") ||
		!entries.includes(FLEET_TEST) ||
		entries.some(
			(entry) =>
				![
					FLEET_TEST,
					"apps/cli/test/vercel-project.test.ts",
					"scripts/ci/lanes/release-integration.sh",
					"scripts/ci/lanes/release-integration.scope.sh",
					"scripts/ci/lanes/release-integration.json",
					"apps/cli/vitest.release-integration.config.ts",
					"apps/cli/test/support/release-integration-test-files.ts",
				].includes(entry),
		)
	)
		return undefined;
	const provider = tree.workspaces.find(
		(ws) => ws.name === "@hobo/ci-gh-actions",
	);
	if (!provider) return undefined;
	const test = tree.read(FLEET_TEST);
	const fixtures = ["hobo.delivery.ts", "hosts.json"].map(
		(name) => `${provider.dir}/deploy/runner-fleet/${name}`,
	);
	return fixtures.every(
		(path) => test?.includes(`"${path}"`) && tree.isFile(path),
	)
		? fixtures
		: undefined;
}

export function reach(
	entries: readonly string[],
	tree: Tree,
): { files: Set<string>; dirs: Set<string> } | { unscoped: string } {
	const byName = new Map(tree.workspaces.map((ws) => [ws.name, ws]));
	const byDepth = [...tree.workspaces].sort(
		(a, b) => b.dir.length - a.dir.length,
	);
	const files = new Set<string>();
	const dirs = new Set<string>();
	const addPackage = (ws: Workspace) => {
		if (dirs.has(ws.dir)) return;
		dirs.add(ws.dir);
		for (const dependency of ws.dependencies) {
			const next = byName.get(dependency);
			if (next) addPackage(next);
		}
	};
	const fixtures = deliveryFixtures(entries, tree);
	const queue = [...entries, ...(fixtures ?? [])];
	const seen = new Set<string>();
	for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
		if (seen.has(file)) continue;
		seen.add(file);
		const owner = byDepth.find((ws) => file.startsWith(`${ws.dir}/`));
		if (owner) addPackage(owner);
		else files.add(file);
		if (!CODE.test(file)) continue;
		const source = tree.read(file);
		if (source === undefined) return { unscoped: `cannot read ${file}` };
		const computed = [...source.matchAll(DYNAMIC_IMPORT)].filter(
			(match) => !match[2],
		);
		if (computed.length) {
			const expression = fixtures && DELIVERY_IMPORTS.get(file);
			if (
				!expression ||
				(file === YARD_LOADER &&
					![
						'const path = join(home, "release-yard.mjs");',
						"if (requested !== path) return unavailable();",
						"return owned(path, yard.topologyDigest);",
						"const source = await verify();",
						"const url = pathToFileURL(path);",
						"const hooks = registerHooks({",
						'return { format: "module", shortCircuit: true, source };',
					].every((line) => source.includes(line))) ||
				computed.length !== 1 ||
				!source.startsWith(expression, computed[0]?.index)
			)
				return { unscoped: `computed import() in ${file}` };
		}
		for (const specifier of literalSpecifiers(source)) {
			if (specifier.startsWith(".")) {
				const base = posix.normalize(
					posix.join(posix.dirname(file), specifier),
				);
				if (base.startsWith("../"))
					return { unscoped: `${file} imports outside the repository` };
				const workspace = byDepth.find((ws) => base.startsWith(`${ws.dir}/`));
				const target =
					(workspace && workspaceDistSource(base, workspace, tree)) ??
					candidates(base).find((path) => tree.isFile(path));
				if (target) queue.push(target);
				else if (!owner || !base.startsWith(`${owner.dir}/`))
					return { unscoped: `cannot resolve ${specifier} from ${file}` };
				continue;
			}
			const ws = byName.get(packageName(specifier));
			if (ws) addPackage(ws);
		}
	}
	return { files, dirs };
}

export function jobScope(
	changedPaths: readonly string[],
	entries: readonly string[],
	tree: Tree,
	options: {
		readonly base?: string | undefined;
		readonly productOnly?: boolean;
	} = {},
): JobScope {
	const changed = changedPaths
		.map((path) => path.trim())
		.filter((path) => path !== "");
	if (changed.length === 0)
		return { run: true, reason: "empty diff (base unresolved?)" };
	const outside = changed.filter(
		(path) => !tree.workspaces.some((ws) => path.startsWith(`${ws.dir}/`)),
	);
	const lanes = affectedLanes(
		outside,
		tree.isFile,
		undefined,
		options.base === undefined ? undefined : cliRootFileReader(options.base),
	);
	if (outside.length > 0 && lanes.mode === "all")
		return { run: true, reason: lanes.reason };
	const always = changed.find(
		(path) =>
			!(
				options.productOnly &&
				WORKFLOW_HARNESS_INPUTS.some((pattern) => pattern.test(path))
			) && CI_INPUTS.some((pattern) => pattern.test(path)),
	);
	if (always)
		return { run: true, reason: `CI or pin input changed: ${always}` };
	const reached = reach(entries, tree);
	if ("unscoped" in reached) return { run: true, reason: reached.unscoped };
	const hit = changed.find(
		(path) =>
			reached.files.has(path) ||
			[...reached.dirs].some((dir) => path.startsWith(`${dir}/`)),
	);
	if (hit)
		return {
			run: true,
			reason: `${hit} is reached from ${entries.join(", ")}`,
		};
	return {
		run: false,
		reason: `no changed path reaches ${entries.join(", ")} (${reached.dirs.size} package(s), ${reached.files.size} file(s))`,
	};
}

export function readWorkspaces(): Workspace[] {
	return readWorkspaceInventory(process.cwd()).map(
		({ name, dir, dependencies }) => ({ dir, name, dependencies }),
	);
}

export function diskTree(): Tree {
	return {
		read: (path) => {
			try {
				return readFileSync(path, "utf8");
			} catch {
				return undefined;
			}
		},
		isFile: (path) => {
			try {
				return statSync(path).isFile();
			} catch {
				return false;
			}
		},
		workspaces: readWorkspaces(),
	};
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const args = process.argv.slice(2);
	const base = args
		.find((arg) => arg.startsWith("--base="))
		?.slice("--base=".length);
	const productOnly = args.includes("--product-only");
	const entries = args.filter((arg) => !arg.startsWith("--"));
	if (entries.length === 0) {
		console.error("usage: job-scope.mts <entry file>... < changed-paths");
		process.exit(2);
	}
	const input = readStdin();
	const scope = jobScope(input.split("\n"), entries, diskTree(), {
		base,
		productOnly,
	});
	console.error(`job-scope: ${scope.run ? "run" : "skip"} (${scope.reason})`);
	process.stdout.write(`run=${scope.run}\n`);
}
