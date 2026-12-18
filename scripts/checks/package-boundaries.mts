#!/usr/bin/env node
import { execSync } from "node:child_process";
import { registerHooks } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { packageBoundariesVerdict, replayLane } from "../lib/lane-verdicts.mts";
import type { BoundaryVerdict } from "../lib/package-boundaries-verdict.mts";

const rootArg = process.argv
	.slice(2)
	.find((arg) => arg.startsWith("--root="))
	?.slice("--root=".length);
const repoRoot =
	rootArg === undefined || rootArg === ""
		? join(dirname(fileURLToPath(import.meta.url)), "..", "..")
		: resolve(rootArg);

type WorkspaceSkeletonValidatedEvent = {
	workspace_rev: string;
	edges: BoundaryVerdict["edges"];
	violations: BoundaryVerdict["violations"];
};

function workspaceRev(): string {
	try {
		return execSync("git rev-parse HEAD", {
			cwd: repoRoot,
			encoding: "utf8",
		}).trim();
	} catch {
		return "unknown";
	}
}

async function main(): Promise<void> {
	const { edges, violations, errors } = await replayLane(
		repoRoot,
		packageBoundariesVerdict,
		async () => {
			await import("../lib/ts-loader.mts");
			const kernelJson = new URL(
				"../../packages/internal/core/kernel/src/json.ts",
				import.meta.url,
			);
			registerHooks({
				resolve(specifier, context, next) {
					return next(
						specifier === "@hobo/core/json" ? kernelJson.href : specifier,
						context,
					);
				},
			});
			const { validateBoundaries } = await import(
				"../lib/package-boundaries-scan.mts"
			);
			return validateBoundaries(repoRoot);
		},
	);

	const event: WorkspaceSkeletonValidatedEvent = {
		workspace_rev: workspaceRev(),
		edges,
		violations,
	};

	console.log(JSON.stringify(event));

	if (errors.length > 0) {
		for (const error of errors) {
			console.error(error);
		}
		process.exit(1);
	}
}

await main();
