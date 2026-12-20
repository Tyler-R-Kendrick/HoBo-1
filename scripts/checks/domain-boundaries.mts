#!/usr/bin/env node
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
	createDomainBoundariesVerdict,
	replayLane,
} from "../lib/lane-verdicts.mts";

const rootArg = process.argv
	.slice(2)
	.find((arg) => arg.startsWith("--root="))
	?.slice("--root=".length);
const rootDir =
	rootArg === undefined || rootArg === ""
		? join(dirname(fileURLToPath(import.meta.url)), "..", "..")
		: resolve(rootArg);

const report = await replayLane(
	rootDir,
	createDomainBoundariesVerdict(rootDir),
	async () => {
		const { checkDomainBoundaries } = await import(
			"../lib/domain-boundaries-scan.mts"
		);
		return checkDomainBoundaries(rootDir);
	},
);

if (report.violations.length === 0) {
	console.log(
		`domain-boundaries: ok (${report.checkedFiles.length} file(s), ${report.checkedModels.length} model(s))`,
	);
	process.exit(0);
}
console.error(
	`domain-boundaries: ${report.violations.length} violation(s) found:`,
);
for (const violation of report.violations) {
	console.error(
		`  [${violation.rule}] ${violation.file}: ${violation.message}`,
	);
}
process.exit(1);
