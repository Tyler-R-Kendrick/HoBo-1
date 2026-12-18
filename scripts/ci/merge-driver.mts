#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
	CATALOG_PATH,
	collectCodes,
	isCatalogSource,
	readSources,
	renderCatalog,
} from "./error-catalog.mts";

export const NESTED_MERGE = "HOBO_MERGE_DRIVER_NESTED";

type Git = Readonly<{ status: number; stdout: string; stderr: string }>;

function git(
	cwd: string,
	args: readonly string[],
	env: NodeJS.ProcessEnv = process.env,
): Git {
	const result = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		env,
		maxBuffer: 1024 * 1024 * 1024,
	});
	return {
		status: result.status ?? 1,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? "",
	};
}

function theirsFromEnvironment(env: NodeJS.ProcessEnv): string | undefined {
	const heads = Object.keys(env)
		.map((name) => /^GITHEAD_([0-9a-f]{40,64})$/u.exec(name)?.[1])
		.filter((sha) => sha !== undefined);
	return heads.length === 1 ? heads[0] : undefined;
}

type MergedTree = Readonly<{ tree: string; conflicted: ReadonlySet<string> }>;

function mergedTree(cwd: string, theirs: string): MergedTree | undefined {
	const merged = git(
		cwd,
		[
			"merge-tree",
			"--write-tree",
			"--name-only",
			"--no-messages",
			"HEAD",
			theirs,
		],
		{ ...process.env, [NESTED_MERGE]: "1" },
	);
	if (merged.status !== 0 && merged.status !== 1) return undefined;
	const [tree, ...conflicted] = merged.stdout.split("\n");
	if (tree === undefined || !/^[0-9a-f]{40,64}$/u.test(tree)) return undefined;
	return {
		tree,
		conflicted: new Set(conflicted.filter((line) => line !== "")),
	};
}

export function catalogOfTree(
	cwd: string,
	merged: MergedTree,
): string | undefined {
	if ([...merged.conflicted].some(isCatalogSource)) return undefined;
	const listed = git(cwd, [
		"ls-tree",
		"-r",
		"-z",
		"--full-tree",
		merged.tree,
		"--",
		"packages",
		"apps",
		"tools",
	]);
	if (listed.status !== 0) return undefined;
	const blobs = listed.stdout
		.split("\0")
		.map((line) => /^\d+ blob ([0-9a-f]+)\t(.+)$/su.exec(line))
		.filter((match) => match !== null)
		.map((match) => ({ blob: match[1] ?? "", path: match[2] ?? "" }))
		.filter(({ path }) => isCatalogSource(path));
	const batch = spawnSync("git", ["cat-file", "--batch"], {
		cwd,
		input: blobs.map(({ blob }) => blob).join("\n"),
		maxBuffer: 1024 * 1024 * 1024,
	});
	if (batch.status !== 0) return undefined;
	const sources = new Map<string, string>();
	const output = batch.stdout;
	let offset = 0;
	for (const { path } of blobs) {
		const headerEnd = output.indexOf(0x0a, offset);
		const size = Number(
			output.subarray(offset, headerEnd).toString("utf8").split(" ")[2],
		);
		const text = output
			.subarray(headerEnd + 1, headerEnd + 1 + size)
			.toString("utf8");
		offset = headerEnd + 1 + size + 1;
		if (text.includes("HOBO_CI_")) sources.set(path, text);
	}
	return renderCatalog(collectCodes(sources));
}

function unresolved(path: string, why: string): number {
	process.stderr.write(
		`merge-driver: ${path} ${why}. Resolve the other conflicts, then run: node --experimental-strip-types --no-warnings scripts/ci/merge-driver.mts refresh\n`,
	);
	return 1;
}

export function mergeCatalog(
	cwd: string,
	files: Readonly<{ ours: string }>,
	env: NodeJS.ProcessEnv = process.env,
): number {
	if (env[NESTED_MERGE] !== undefined) return 0;
	const theirs = theirsFromEnvironment(env);
	if (theirs === undefined)
		return unresolved(CATALOG_PATH, "was merged outside `git merge`");
	const merged = mergedTree(cwd, theirs);
	const page = merged === undefined ? undefined : catalogOfTree(cwd, merged);
	if (page === undefined)
		return unresolved(CATALOG_PATH, "is generated from sources that conflict");
	writeFileSync(files.ours, page);
	return 0;
}

export function refresh(cwd: string): number {
	writeFileSync(
		join(cwd, CATALOG_PATH),
		renderCatalog(collectCodes(readSources(cwd))),
	);
	return 0;
}

function main(argv: readonly string[], cwd: string): number {
	const [mode, base, ours, theirs] = argv;
	if (mode === "refresh") return refresh(cwd);
	if (base === undefined || ours === undefined || theirs === undefined) {
		process.stderr.write(
			"usage: merge-driver.mts catalog %O %A %B %P | refresh\n",
		);
		return 2;
	}
	if (mode === "catalog") return mergeCatalog(cwd, { ours });
	process.stderr.write(`merge-driver: unknown mode ${mode}\n`);
	return 2;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href)
	process.exitCode = main(process.argv.slice(2), resolve(process.cwd()));
