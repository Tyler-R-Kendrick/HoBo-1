import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	DEFAULT_MAIN_WORKSPACE_PARALLEL_CAP,
	mainWorkspaceParallelCap,
	readCommittedRunnerRouting,
} from "../ci/plan-main-workspace-shards.mts";
import { readRunnerRouting } from "../ci/runner-routing.mts";

const REPO_ROOT = join(import.meta.dirname, "..", "..");
const SCRIPTS_CI = join(REPO_ROOT, "scripts", "ci");

const IMPORT_PATTERN =
	/^\s*import\s+(?:type\s+)?(?:[\w*{}\s$,]+\s+from\s+)?["']([^"']+)["']/gm;

function collectRelativeCiModules(
	entry: string,
	seen = new Set<string>(),
): string[] {
	const absolute = resolve(entry);
	if (seen.has(absolute)) return [...seen];
	seen.add(absolute);
	const source = readFileSync(absolute, "utf8");
	for (const match of source.matchAll(IMPORT_PATTERN)) {
		const specifier = match[1];
		if (specifier === undefined) continue;
		if (specifier.startsWith("node:")) continue;
		if (!specifier.startsWith(".")) {
			throw new Error(`${absolute} imports non-builtin package ${specifier}`);
		}
		const next = fileURLToPath(
			new URL(specifier, pathToFileURL(`${dirname(absolute)}/`)),
		);
		void collectRelativeCiModules(next, seen);
	}
	return [...seen];
}

function plan(env: Record<string, string>) {
	return spawnSync(
		process.execPath,
		[
			"--experimental-strip-types",
			"--no-warnings",
			"scripts/ci/plan-main-workspace-shards.mts",
		],
		{
			cwd: REPO_ROOT,
			env: {
				PATH: process.env.PATH ?? "",
				EVENT_NAME: "workflow_dispatch",
				...env,
			},
			encoding: "utf8",
		},
	);
}

describe("main-gate-plan install-free", () => {
	it("sizes shards from committed routing policy, never from a reading of the fleet or the environment", () => {
		assert.equal(DEFAULT_MAIN_WORKSPACE_PARALLEL_CAP, 8);
		assert.equal(mainWorkspaceParallelCap(undefined), 8);
		const project = JSON.parse(
			readFileSync(join(REPO_ROOT, ".hobo/ci.json"), "utf8"),
		);
		const committed = readRunnerRouting(JSON.stringify(project));
		assert.ok(committed);
		assert.deepEqual(readCommittedRunnerRouting(REPO_ROOT), committed);
		assert.equal(mainWorkspaceParallelCap(committed), 4);
		project.runnerRouting.mainWorkspaceParallelCap = 2;
		assert.equal(
			mainWorkspaceParallelCap(readRunnerRouting(JSON.stringify(project))),
			2,
		);
		for (const value of [0, 33, 2.5, "two"]) {
			project.runnerRouting.mainWorkspaceParallelCap = value;
			assert.equal(
				mainWorkspaceParallelCap(readRunnerRouting(JSON.stringify(project))),
				8,
				String(value),
			);
		}
		assert.equal(
			readCommittedRunnerRouting(join(REPO_ROOT, "nowhere")),
			undefined,
		);
	});

	it("loads only builtins on the plan-main-workspace-shards dependency graph, and no capacity reader", () => {
		assert.ok(!existsSync(join(SCRIPTS_CI, "load-fleet-capacity.mts")));
		const entry = join(SCRIPTS_CI, "plan-main-workspace-shards.mts");
		const modules = collectRelativeCiModules(entry);
		for (const path of modules) {
			const source = readFileSync(path, "utf8");
			assert.doesNotMatch(source, /HOBO_CI_FLEET_|free_?slots/iu, path);
			for (const match of source.matchAll(IMPORT_PATTERN)) {
				const specifier = match[1];
				if (specifier === undefined) continue;
				assert.ok(
					specifier.startsWith("node:") || specifier.startsWith("."),
					`${path} imports ${specifier}`,
				);
			}
		}
	});

	it("runs plan-main-workspace-shards without resolving workspace node_modules", () => {
		const bin = mkdtempSync(join(tmpdir(), "hobo-install-free-plan-"));
		try {
			const tasks = JSON.stringify({
				tasks: [
					{ taskId: "@hobo/cli#test", task: "test", directory: "apps/cli" },
				],
			});
			writeFileSync(
				join(bin, "mise"),
				`#!/bin/sh\n[ "$1 $2 $3" = "exec -- turbo" ] || exit 1\nprintf '%s\\n' '${tasks}'\n`,
				{ mode: 0o755 },
			);
			const capped = plan({
				PATH: [bin, process.env.PATH ?? ""].join(delimiter),
				MAIN_WORKSPACE_PARALLEL_CAP: "2",
			});
			assert.equal(capped.status, 0, `${capped.stdout}\n${capped.stderr}`);
			assert.match(capped.stderr, /parallelCap=4/u);
		} finally {
			rmSync(bin, { recursive: true, force: true });
		}
	});
});
