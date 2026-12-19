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

import { defaultLintCacheDir, workingTreeSnapshot } from "./lint-cache.mts";

export interface VerdictSchema<T> {
	safeParse(
		value: unknown,
	): { readonly success: true; readonly data: T } | { readonly success: false };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function submoduleEnvironment(): NodeJS.ProcessEnv {
	return Object.fromEntries(
		Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
	);
}

function submoduleState(
	root: string,
	ids: Map<string, string>,
	staged: string,
): string {
	const parts: string[] = [];
	for (const entry of staged.split("\0")) {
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

export async function treeDigest(
	root: string,
	scopePaths?: readonly string[],
): Promise<string> {
	const { ids, staged } = await workingTreeSnapshot(root, scopePaths);
	const hash = createHash("sha256");
	hash.update(process.version);
	hash.update("\0");
	hash.update(submoduleState(root, ids, staged));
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
	scopePaths?: readonly string[],
): Promise<string> {
	const hash = createHash("sha256");
	hash.update(tree ?? (await treeDigest(root, scopePaths)));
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

export type Rendered = {
	readonly stdout: string;
	readonly stderr: string;
	readonly exitCode: number;
};

export const Rendered: VerdictSchema<Rendered> = {
	safeParse(value: unknown) {
		if (
			isPlainRecord(value) &&
			typeof value.stdout === "string" &&
			typeof value.stderr === "string" &&
			typeof value.exitCode === "number"
		) {
			return {
				success: true,
				data: {
					stdout: value.stdout,
					stderr: value.stderr,
					exitCode: value.exitCode,
				},
			};
		}
		return { success: false };
	},
};

const RETAINED_VERDICTS = 16;

function storedVerdicts<T>(
	file: string,
	schema: VerdictSchema<T>,
): [string, T][] {
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch {
		return [];
	}
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return [];
	}
	if (!isPlainRecord(raw) || !Array.isArray(raw.verdicts)) return [];
	const out: [string, T][] = [];
	for (const entry of raw.verdicts) {
		if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string")
			return [];
		const parsed = schema.safeParse(entry[1]);
		if (!parsed.success) return [];
		out.push([entry[0], parsed.data]);
	}
	return out;
}

async function verdictKey(
	root: string,
	extraInputs: readonly string[],
	keyParts: readonly string[],
	tree?: string,
	scopePaths?: readonly string[],
): Promise<string> {
	return createHash("sha256")
		.update(await inputDigest(root, extraInputs, tree, scopePaths))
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
	schema: VerdictSchema<T>,
	tree: string | undefined,
	scopePaths?: readonly string[],
): Promise<T | undefined> {
	const digest = await verdictKey(root, extraInputs, keyParts, tree, scopePaths);
	return storedVerdicts(verdictFile(root, name), schema).find(
		([key]) => key === digest,
	)?.[1];
}

export async function replayOrRun<T>(
	root: string,
	name: string,
	extraInputs: readonly string[],
	keyParts: readonly string[],
	schema: VerdictSchema<T>,
	run: () => Promise<T>,
	scopePaths?: readonly string[],
): Promise<T> {
	const directory = defaultLintCacheDir(root);
	const file = verdictFile(root, name);
	const digest = await verdictKey(
		root,
		extraInputs,
		keyParts,
		undefined,
		scopePaths,
	);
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
