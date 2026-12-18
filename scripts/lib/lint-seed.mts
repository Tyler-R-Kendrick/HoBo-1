import { spawnSync } from "node:child_process";
import process from "node:process";

import {
	cacheMatches,
	engineFingerprint,
	type LintEngine,
	seedCache,
} from "./lint-cache.mts";

export const LINT_SEED_REF = "refs/hobo/lint-cache";
export const LINT_SEED_FETCH_TIMEOUT_MS = 20_000;

function seedText(root: string, engine: LintEngine): string | undefined {
	const result = spawnSync(
		"git",
		["cat-file", "blob", `${LINT_SEED_REF}:${engine.name}.cache`],
		{ cwd: root, encoding: "utf8", maxBuffer: 512 * 1024 * 1024 },
	);
	return result.status === 0 ? result.stdout : undefined;
}

function fetchSeed(root: string, remote: string): boolean {
	const result = spawnSync(
		"git",
		[
			"fetch",
			"--quiet",
			"--no-tags",
			"--no-write-fetch-head",
			remote,
			`+${LINT_SEED_REF}:${LINT_SEED_REF}`,
		],
		{
			cwd: root,
			stdio: "ignore",
			timeout: LINT_SEED_FETCH_TIMEOUT_MS,
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		},
	);
	return result.status === 0;
}

export interface SeedOptions {
	readonly remote?: string;
	readonly fetch?: boolean;
}

export function seedLintCache(
	root: string,
	cacheDir: string,
	engines: readonly LintEngine[],
	options: SeedOptions = {},
): readonly string[] {
	const stale = engines
		.map((engine) => ({ engine, fingerprint: engineFingerprint(root, engine) }))
		.filter(
			({ engine, fingerprint }) => !cacheMatches(cacheDir, engine, fingerprint),
		);
	if (stale.length === 0) return [];
	const apply = ({ engine, fingerprint }: (typeof stale)[number]): boolean => {
		const text = seedText(root, engine);
		return text !== undefined && seedCache(cacheDir, engine, fingerprint, text);
	};
	const seeded = stale.filter(apply);
	const pending = stale.filter((entry) => !seeded.includes(entry));
	if (
		pending.length > 0 &&
		options.fetch !== false &&
		fetchSeed(root, options.remote ?? "origin")
	)
		seeded.push(...pending.filter(apply));
	return seeded.map(({ engine }) => engine.name);
}
