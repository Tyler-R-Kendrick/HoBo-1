#!/usr/bin/env node
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { z } from "zod";

import { treeDigest } from "../lib/check-verdict.mts";
import {
	createDomainBoundariesVerdict,
	docsVerdict,
	oraclesVerdict,
	packageBoundariesVerdict,
	passedFromCache,
	testDepsVerdict,
} from "../lib/lane-verdicts.mts";

const LANES = [
	"lint:all",
	"lint:test-deps",
	"lint:boundaries",
	"lint:oracles",
	"lint:domain-boundaries",
	"lint:docs",
	"lint:shell:changed",
] as const;

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const { scripts } = z
	.object({ scripts: z.record(z.string(), z.string()) })
	.parse(JSON.parse(readFileSync(join(root, "package.json"), "utf8")));
const env = {
	...process.env,
	PATH: [join(root, "node_modules", ".bin"), process.env.PATH ?? ""].join(
		delimiter,
	),
};

interface LaneResult {
	readonly lane: string;
	readonly code: number;
	readonly output: string;
	readonly elapsed: number;
}

function run(lane: string): Promise<LaneResult> {
	const command = scripts[lane];
	if (command === undefined)
		return Promise.resolve({
			lane,
			code: 2,
			output: `package.json has no ${lane} script\n`,
			elapsed: 0,
		});
	const started = performance.now();
	return new Promise((done) => {
		const child = spawn(command, { cwd: root, env, shell: true });
		const chunks: Buffer[] = [];
		child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
		child.stderr.on("data", (chunk: Buffer) => chunks.push(chunk));
		child.on("close", (code) =>
			done({
				lane,
				code: code ?? 2,
				output: Buffer.concat(chunks).toString("utf8"),
				elapsed: Math.round(performance.now() - started),
			}),
		);
	});
}

const started = performance.now();
const tree = treeDigest(root);
const REPLAYED = {
	"lint:test-deps": () =>
		passedFromCache(root, testDepsVerdict([], process.env.CI), tree),
	"lint:boundaries": () =>
		passedFromCache(root, packageBoundariesVerdict, tree),
	"lint:oracles": () => passedFromCache(root, oraclesVerdict([]), tree),
	"lint:domain-boundaries": () =>
		passedFromCache(root, createDomainBoundariesVerdict(root), tree),
	"lint:docs": () => passedFromCache(root, docsVerdict, tree),
} satisfies Partial<Record<(typeof LANES)[number], () => Promise<boolean>>>;

async function replayOrSpawn(
	lane: (typeof LANES)[number],
): Promise<LaneResult> {
	const replayed = performance.now();
	if (await new Map(Object.entries(REPLAYED)).get(lane)?.())
		return {
			lane,
			code: 0,
			output: "",
			elapsed: Math.round(performance.now() - replayed),
		};
	return run(lane);
}

const results = await Promise.all(LANES.map(replayOrSpawn));
let failed = false;
for (const result of results) {
	if (result.code === 0) {
		console.log(`ok    ${result.lane} (${result.elapsed}ms)`);
		continue;
	}
	failed = true;
	process.stderr.write(result.output);
	console.error(
		`fail  ${result.lane} (exit ${result.code}, ${result.elapsed}ms)`,
	);
}
console.log(
	`lint lanes finished in ${Math.round(performance.now() - started)}ms`,
);
process.exit(failed ? 1 : 0);
