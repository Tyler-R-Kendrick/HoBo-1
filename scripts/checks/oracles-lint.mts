#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { oraclesVerdict, replayLane } from "../lib/lane-verdicts.mts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PACKAGES =
	"packages/internal/{ci/core,core/commands,core/control-plane,economics/dispatcher}";

const verdict = await replayLane(
	root,
	oraclesVerdict(process.argv.slice(2)),
	() => {
		const result = spawnSync(
			join(root, "node_modules", ".bin", "eslint"),
			[
				"--cache",
				"--cache-strategy",
				"content",
				"--cache-location",
				"node_modules/.cache/hobo-lint/eslint-oracles",
				"--config",
				"eslint.oracle.config.mjs",
				`${PACKAGES}/test/*.oracle.test.ts`,
				`${PACKAGES}/src/**/*.ts`,
				...process.argv.slice(2),
			],
			{ cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
		);
		if (result.error) throw result.error;
		if (result.status !== 0 && result.status !== 1)
			throw new Error(`eslint exited ${result.status}: ${result.stderr}`);
		return Promise.resolve({
			stdout: result.stdout,
			stderr: result.stderr,
			exitCode: result.status,
		});
	},
);

process.stdout.write(verdict.stdout);
process.stderr.write(verdict.stderr);
process.exit(verdict.exitCode);
