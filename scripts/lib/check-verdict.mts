import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";

import { z } from "zod";

import { defaultLintCacheDir, workingTreeContentIds } from "./lint-cache.mts";

function submoduleEnvironment(): NodeJS.ProcessEnv {
	return Object.fromEntries(
		Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
	);
}

function submoduleState(root: string, ids: Map<string, string>): string {
	const listed = execFileSync("git", ["-C", root, "ls-files", "-s", "-z"], {
		encoding: "utf8",
		maxBuffer: 256 * 1024 * 1024,
	});
	const parts: string[] = [];
	for (const entry of listed.split("\0")) {
		if (!entry.startsWith("160000 ")) continue;
		const submodule = entry.slice(entry.indexOf("\t") + 1);
		parts.push(entry);
		if (!existsSync(path.join(root, submodule, ".git"))) continue;
		const at = path.join(root, submodule);
		const env = submoduleEnvironment();
		parts.push(
			execFileSync("git", ["-C", at, "rev-parse", "HEAD"], {
				encoding: "utf8",
				env,
			}),
			execFileSync(
				"git",
				["-C", at, "status", "--porcelain=v1", "-z", "--untracked-files=no"],
				{ encoding: "utf8", env, maxBuffer: 256 * 1024 * 1024 },
			),
		);
		ids.delete(submodule);
	}
	return parts.join("\n");
}

export async function treeDigest(root: string): Promise<string> {
	const ids = await workingTreeContentIds(root);
	const hash = createHash("sha256");
	hash.update(process.version);
	hash.update("\0");
	hash.update(submoduleState(root, ids));
	for (const [file, id] of [...ids].sort(([a], [b]) => (a < b ? -1 : 1))) {
		hash.update("\0");
		hash.update(file);
		hash.update("\0");
		hash.update(id);
	}
	return hash.digest("hex");
}

export async function inputDigest(
	root: string,
	extraInputs: readonly string[],
	tree?: string,
): Promise<string> {
	const hash = createHash("sha256");
	hash.update(tree ?? (await treeDigest(root)));
	for (const input of extraInputs) {
		hash.update("\0");
		hash.update(input);
		hash.update("\0");
		try {
			hash.update(readFileSync(path.join(root, input)));
		} catch {
			hash.update("missing");
		}
	}
	return hash.digest("hex");
}

export const Rendered = z.object({
	stdout: z.string(),
	stderr: z.string(),
	exitCode: z.number(),
});

export type Rendered = z.infer<typeof Rendered>;

const RETAINED_VERDICTS = 16;

function storedVerdicts<T>(file: string, schema: z.ZodType<T>): [string, T][] {
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch {
		return [];
	}
	const stored = z
		.object({ verdicts: z.array(z.tuple([z.string(), schema])) })
		.safeParse(JSON.parse(text));
	return stored.success ? stored.data.verdicts : [];
}

async function verdictKey(
	root: string,
	extraInputs: readonly string[],
	keyParts: readonly string[],
	tree?: string,
): Promise<string> {
	return createHash("sha256")
		.update(await inputDigest(root, extraInputs, tree))
		.update(JSON.stringify(keyParts))
		.digest("hex");
}

function verdictFile(root: string, name: string): string {
	return path.join(defaultLintCacheDir(root), `${name}-verdicts.json`);
}

export async function storedVerdict<T>(
	root: string,
	name: string,
	extraInputs: readonly string[],
	keyParts: readonly string[],
	schema: z.ZodType<T>,
	tree: string,
): Promise<T | undefined> {
	const digest = await verdictKey(root, extraInputs, keyParts, tree);
	return storedVerdicts(verdictFile(root, name), schema).find(
		([key]) => key === digest,
	)?.[1];
}

export async function replayOrRun<T>(
	root: string,
	name: string,
	extraInputs: readonly string[],
	keyParts: readonly string[],
	schema: z.ZodType<T>,
	run: () => Promise<T>,
): Promise<T> {
	const directory = defaultLintCacheDir(root);
	const file = verdictFile(root, name);
	const digest = await verdictKey(root, extraInputs, keyParts);
	const verdicts = storedVerdicts(file, schema);
	const known = verdicts.find(([key]) => key === digest);
	if (known !== undefined) return known[1];
	const result = await run();
	const kept: [string, T][] = [
		[digest, result],
		...verdicts.slice(0, RETAINED_VERDICTS - 1),
	];
	try {
		mkdirSync(directory, { recursive: true });
		const temporary = `${file}.${process.pid}.tmp`;
		writeFileSync(temporary, JSON.stringify({ verdicts: kept }));
		renameSync(temporary, file);
	} catch {
		return result;
	}
	return result;
}
