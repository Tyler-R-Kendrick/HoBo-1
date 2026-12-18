import { execFileSync, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { GIT_OUTPUT_MAX_BUFFER } from "../lib/git-output.ts";
import { readMergeHeads } from "../lib/staged-merge-files.mts";
import {
	packageDirFor,
	parseWorkspaceGlobs,
} from "../lib/workspace-packages.mts";

const config = "pnpm-workspace.yaml";

export function checkPrScope(
	staged: boolean,
	base?: string,
	cwd = process.cwd(),
): string | undefined {
	function git(...args: string[]) {
		return execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			maxBuffer: GIT_OUTPUT_MAX_BUFFER,
			stdio: "pipe",
		});
	}

	const parents = staged ? readMergeHeads(cwd) : [];
	const diffs: { scope: string; from: string; paths: string[] }[] = [];
	function pathsFrom(...refs: string[]) {
		return git(
			"diff",
			"--no-renames",
			"--name-only",
			"-z",
			...(staged ? ["--cached"] : []),
			...refs,
			"--",
		)
			.split("\0")
			.filter(Boolean);
	}
	if (staged) {
		let stagedPaths = pathsFrom();
		for (const parent of parents) {
			const relativeToParent = new Set(pathsFrom(parent));
			stagedPaths = stagedPaths.filter((path) => relativeToParent.has(path));
		}
		diffs.push({ scope: "Staged", from: "HEAD", paths: stagedPaths });
	}
	if (base !== undefined) {
		const from = git("merge-base", "--", base, "HEAD", ...parents).trim();
		diffs.push({
			scope: "PR",
			from,
			paths: staged ? pathsFrom(from) : pathsFrom(from, "HEAD"),
		});
	}
	if (diffs.every(({ paths }) => paths.length < 2)) return;

	const tracked = new Set(
		(staged
			? git("ls-files", "--cached", "-z", "--", config, "*/package.json")
			: git("ls-tree", "-r", "--name-only", "-z", "HEAD")
		).split("\0"),
	);
	const globs = tracked.has(config)
		? parseWorkspaceGlobs(git("show", `${staged ? "" : "HEAD"}:${config}`))
		: [];
	if (tracked.has(config) && !globs.length)
		throw new Error(`Cannot read packages from ${config}`);
	function packagesOf(from: string, paths: readonly string[]) {
		const previous =
			paths.includes(config) && git("ls-tree", from, "--", config)
				? parseWorkspaceGlobs(git("show", `${from}:${config}`))
				: undefined;
		const changed = new Set(paths);
		const exists = (path: string) => tracked.has(path) || changed.has(path);
		const packages = new Map<string, number>();
		for (const path of paths) {
			const dir =
				packageDirFor(path, { globs, exists }) ??
				(previous && packageDirFor(path, { globs: previous, exists }));
			if (dir) packages.set(dir, (packages.get(dir) ?? 0) + 1);
		}
		return packages;
	}
	function isAncestor(commit: string, refs: readonly string[]) {
		return refs.some(
			(ref) =>
				spawnSync("git", ["merge-base", "--is-ancestor", commit, ref], {
					cwd,
					stdio: "ignore",
				}).status === 0,
		);
	}
	function commitPaths(commit: string, merge: boolean) {
		return git(
			"diff-tree",
			"-r",
			"--no-commit-id",
			"--name-only",
			"-z",
			...(merge ? ["--cc"] : ["--no-renames"]),
			commit,
		)
			.split("\0")
			.filter(Boolean);
	}
	function foldedLayers(tip: string, floor: readonly string[]) {
		const layers: { tip: string; from: string; paths: Set<string> }[] = [];
		const own = { tip, from: floor[0] ?? tip, paths: new Set<string>() };
		layers.push(own);
		const history = git(
			"rev-list",
			"--first-parent",
			"--parents",
			tip,
			"--not",
			...floor,
		)
			.trim()
			.split("\n")
			.filter(Boolean);
		for (const line of history) {
			const [commit = "", first = "", ...others] = line.split(" ");
			for (const path of commitPaths(commit, others.length > 0))
				own.paths.add(path);
			for (const other of others)
				if (!isAncestor(other, [...floor, first]))
					layers.push(...foldedLayers(other, [...floor, first]));
		}
		return layers;
	}
	for (const { scope, from, paths } of diffs) {
		if (paths.length < 2) continue;
		const packages = packagesOf(from, paths);
		if (packages.size > 1 && scope === "PR" && !staged && base !== undefined) {
			const layers = foldedLayers("HEAD", [base]);
			const mixed = layers
				.map((layer) => ({
					tip: layer.tip,
					packages: packagesOf(from, [...layer.paths]),
				}))
				.find((layer) => layer.packages.size > 1);
			if (layers.length > 1 && !mixed) continue;
			if (layers.length > 1 && mixed)
				return [
					`Folded layer ${mixed.tip.slice(0, 12)} changes span ${mixed.packages.size} workspace packages.`,
					...[...mixed.packages].map(
						([dir, count]) =>
							`  ${dir} (${count} changed path${count === 1 ? "" : "s"})`,
					),
					"Each folded layer of a stack must change at most one workspace package.",
				].join("\n");
		}
		if (packages.size > 1)
			return [
				`${scope} changes span ${packages.size} workspace packages.`,
				...[...packages].map(
					([dir, count]) =>
						`  ${dir} (${count} changed path${count === 1 ? "" : "s"})`,
				),
				"Split the work into small PRs by package. For vertical features use gh stack, dependencies first. Separate commits in one PR still count together.",
				"Check each layer against its immediate parent (HOBO_ARCHITECTURE_BASE=<parent> for the hook). See CONTRIBUTING.md.",
			].join("\n");
	}
}

export function lintPrScope(staged: boolean, base?: string): number {
	try {
		const error = checkPrScope(staged, base);
		if (error) {
			console.error(`fail  lint:pr-scope — ${error}`);
			return 1;
		}
		console.log("ok  lint:pr-scope — at most one workspace package changed.");
		return 0;
	} catch (error) {
		console.error(
			`fail  lint:pr-scope — could not check ${base ?? "the index"}: ${error instanceof Error ? error.message : String(error)}`,
		);
		return 2;
	}
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
	const staged = process.argv.includes("--staged");
	const base = process.argv
		.find((arg) => arg.startsWith("--base="))
		?.slice("--base=".length);
	process.exit(lintPrScope(staged, base ?? (staged ? undefined : "HEAD~1")));
}
