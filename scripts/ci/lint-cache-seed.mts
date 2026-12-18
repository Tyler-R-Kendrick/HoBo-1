#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { defaultLintCacheDir } from "../lib/lint-cache.mts";
import { LINT_SEED_REF } from "../lib/lint-seed.mts";
import { writeRoutingSlip } from "./routing-slip-probe.mts";
import {
	asObject,
	asText,
	githubHeaders,
	type JsonValue,
	parseJson,
} from "./runner-routing.mts";

type Fetch = typeof fetch;

export interface SeedPublish {
	readonly apiUrl: string;
	readonly repository: string;
	readonly token: string;
	readonly fetch: Fetch;
	readonly source: string;
	readonly files: ReadonlyMap<string, Buffer>;
}

export function seedFiles(cacheDir: string): Map<string, Buffer> {
	const files = new Map<string, Buffer>();
	if (!existsSync(cacheDir)) return files;
	for (const name of readdirSync(cacheDir).sort()) {
		if (name.endsWith(".cache") && !name.includes(".tmp"))
			files.set(name, readFileSync(path.join(cacheDir, name)));
	}
	return files;
}

async function post(
	input: SeedPublish,
	route: string,
	body: JsonValue,
): Promise<string> {
	const headers = githubHeaders(input.token);
	headers.set("content-type", "application/json");
	const response = await input.fetch(
		`${input.apiUrl.replace(/\/$/u, "")}/repos/${input.repository}/git/${route}`,
		{
			method: "POST",
			headers,
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(60_000),
		},
	);
	const sha = asText(asObject(parseJson(await response.text()))?.sha);
	if (response.status !== 201 || sha === undefined)
		throw new Error(`POST /git/${route} answered ${response.status}`);
	return sha;
}

export async function publishSeed(input: SeedPublish): Promise<string> {
	const tree: JsonValue[] = [];
	for (const [name, bytes] of input.files) {
		const sha = await post(input, "blobs", {
			content: bytes.toString("base64"),
			encoding: "base64",
		});
		tree.push({ path: name, mode: "100644", type: "blob", sha });
	}
	const treeSha = await post(input, "trees", { tree });
	const written = await writeRoutingSlip({
		apiUrl: input.apiUrl,
		repository: input.repository,
		token: input.token,
		fetch: input.fetch,
		ref: LINT_SEED_REF,
		message: `lint cache for ${input.source}\n`,
		treeSha,
	});
	return written.commitSha;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	const root = path.resolve(
		path.dirname(fileURLToPath(import.meta.url)),
		"..",
		"..",
	);
	const token = process.env.GITHUB_TOKEN ?? "";
	const repository = process.env.GITHUB_REPOSITORY ?? "";
	const files = seedFiles(
		process.env.HOBO_LINT_CACHE_DIR ?? defaultLintCacheDir(root),
	);
	if (token === "" || repository === "" || files.size === 0) {
		console.error(
			"fail  lint cache seed — needs GITHUB_TOKEN, GITHUB_REPOSITORY and a filled lint cache.",
		);
		process.exit(2);
	}
	const commit = await publishSeed({
		apiUrl: process.env.GITHUB_API_URL ?? "https://api.github.com",
		repository,
		token,
		fetch,
		source: process.env.GITHUB_SHA ?? "unknown",
		files,
	});
	console.log(
		`ok  lint cache seed — ${[...files.keys()].join(", ")} at ${LINT_SEED_REF} (${commit}).`,
	);
}
