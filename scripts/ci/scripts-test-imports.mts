import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { isManualVerificationTest } from "../lib/manual-verification-tests.mts";
import {
	gitLsFiles,
	readFilesFrom,
	readShard,
	selectShard,
	type TestShard,
} from "../lib/unit-test-selection.ts";
import { asObject, asText, type JsonValue } from "./attestation.mts";

const RELATIVE_IMPORT =
	/(?:\bfrom|\bimport\s*\(?)\s*["'](\.{1,2}\/[^"']+)["']/gu;
const WORKSPACE_SOURCE_PATH =
	/["']((?:packages|apps|tools)\/(?:[\w.-]+\/)+?)(?:src|dist)\//gu;

export function packagesScriptsTestsImport(
	shard?: TestShard,
	only?: ReadonlySet<string>,
	promotion = false,
): readonly string[] {
	const candidates = new Set([
		...gitLsFiles(["scripts/test/*.test.ts"]),
		...(only ?? []),
	]);
	const files = [...candidates].filter(
		(file) =>
			/^scripts\/test\/[^/]+\.test\.ts$/u.test(file) &&
			existsSync(file) &&
			(only === undefined || only.has(file)) &&
			(!promotion || !isManualVerificationTest(file)),
	);
	const queue = shard === undefined ? files : selectShard(files, shard);
	const seen = new Set<string>();
	const directories = new Set<string>();
	for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
		if (seen.has(file)) continue;
		seen.add(file);
		const text = readFileSync(file, "utf8");
		if (!file.endsWith(".test.ts")) {
			for (const [, path = ""] of text.matchAll(WORKSPACE_SOURCE_PATH)) {
				const directory = path.slice(0, -1);
				if (existsSync(join(directory, "package.json")))
					directories.add(directory);
			}
		}
		for (const [, specifier = ""] of text.matchAll(RELATIVE_IMPORT)) {
			const target = normalize(join(dirname(file), specifier));
			const owner = /^((?:packages|apps|tools)\/.+?)\/(?:src|dist)\//u.exec(
				target,
			)?.[1];
			if (owner !== undefined) directories.add(owner);
			else if (target.startsWith("scripts/")) {
				const source = [
					target,
					target.replace(/\.js$/u, ".ts"),
					target.replace(/\.mjs$/u, ".mts"),
				].find((candidate) => existsSync(candidate));
				if (source !== undefined) queue.push(source);
			}
		}
	}
	return [...directories].sort().map((directory) => {
		const parsed: JsonValue = JSON.parse(
			readFileSync(join(directory, "package.json"), "utf8"),
		);
		const name = asText(asObject(parsed)?.name);
		assert.ok(name, `${directory}/package.json has no name`);
		return name;
	});
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const args = process.argv.slice(2);
	const filters = packagesScriptsTestsImport(
		readShard(args),
		readFilesFrom(args),
		args.includes("--promotion"),
	).map((name) => `--filter=${name}...`);
	if (filters.length > 0) process.stdout.write(`${filters.join("\n")}\n`);
}
