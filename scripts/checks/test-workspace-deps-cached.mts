#!/usr/bin/env node
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { replayLane, testDepsVerdict } from "../lib/lane-verdicts.mts";
import { defaultLintCacheDir } from "../lib/lint-cache.mts";

const args = process.argv.slice(2);
const rootArg = args.indexOf("--root");
const rootValue = rootArg >= 0 ? args[rootArg + 1] : undefined;
const root = rootValue
	? resolve(rootValue)
	: join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const rendered = await replayLane(
	root,
	testDepsVerdict(args, process.env.CI),
	async () => {
		const [{ renderTestWorkspaceDeps }, { moduleFactsCache }] =
			await Promise.all([
				import("./test-workspace-deps.mts"),
				import("../lib/module-facts-cache.mts"),
			]);
		const facts = moduleFactsCache(root, defaultLintCacheDir(root));
		const result = renderTestWorkspaceDeps(root, args, process.env.CI, {
			facts,
		});
		facts.save();
		return result;
	},
);
process.stdout.write(rendered.stdout);
process.stderr.write(rendered.stderr);
process.exitCode = rendered.exitCode;
