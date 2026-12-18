import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
	matchesGlob,
	scanVocabulary,
	type VocabularyFinding,
} from "../checks/fleet-vocabulary.mts";

const repoRoot = join(import.meta.dirname, "..", "..");
const fixtures = join(import.meta.dirname, "fixtures", "fleet-vocabulary");

function found(tree: string): Array<{ rule: number; path: string }> {
	return scanVocabulary(join(fixtures, tree))
		.map(({ rule, path }: VocabularyFinding) => ({ rule, path }))
		.sort((a, b) => a.rule - b.rule || a.path.localeCompare(b.path));
}

describe("fleet:vocabulary rules", () => {
	it("rule 1 refuses an import of, or a dependency on, @nats-io/* outside fleet-nats", () => {
		expect(found("rule-1")).toEqual([
			{ rule: 1, path: "packages/demo/app/package.json" },
			{ rule: 1, path: "packages/demo/app/src/bus.ts" },
			{ rule: 1, path: "packages/demo/app/test/lazy.ts" },
		]);
	});

	it("rule 2 refuses an import of, or a dependency on, @number0/iroh outside fleet-p2p", () => {
		expect(found("rule-2")).toEqual([
			{ rule: 2, path: "packages/demo/app/package.json" },
			{ rule: 2, path: "packages/demo/app/src/p2p.ts" },
			{ rule: 2, path: "scripts/dial.mts" },
		]);
	});

	it("rule 3 refuses a function, const, class or object method with a fleet-owned name", () => {
		expect(found("rule-3")).toEqual([
			{ rule: 3, path: "packages/demo/app/src/dpop.ts" },
			{ rule: 3, path: "packages/demo/app/src/envelope.ts" },
			{ rule: 3, path: "packages/demo/app/src/rank.ts" },
			{ rule: 3, path: "scripts/turns.mts" },
		]);
	});

	it("rule 4 refuses a proto message with a fleet record name outside fleet/data-models", () => {
		expect(found("rule-4")).toEqual([
			{ rule: 4, path: "packages/adapters/deep/data-models/deep.proto" },
			{ rule: 4, path: "packages/demo/app/data-models/app.proto" },
		]);
		const details = scanVocabulary(join(fixtures, "rule-4")).map(
			(finding) => finding.detail,
		);
		expect(details.some((detail) => detail.includes("ClaimSet"))).toBe(false);
	});

	it("rule 4 reads no declaration from a proto comment that names a fleet record", () => {
		const tree = mkdtempSync(join(tmpdir(), "fleet-vocabulary-comment-"));
		try {
			mkdirSync(join(tree, "packages", "demo", "app", "data-models"), {
				recursive: true,
			});
			writeFileSync(
				join(tree, "packages", "demo", "app", "data-models", "app.proto"),
				[
					'syntax = "proto3";',
					"",
					"// message Claim is named in a comment.",
					"message Account {",
					"  string id = 1;",
					"}",
					"",
				].join("\n"),
			);
			expect(scanVocabulary(tree)).toEqual([]);
		} finally {
			rmSync(tree, { recursive: true, force: true });
		}
	});

	it("rule 5 refuses an identifier containing InternalMesh, and never scans the guard", () => {
		expect(found("rule-5")).toEqual([
			{ rule: 5, path: "packages/demo/app/src/mesh.ts" },
			{ rule: 5, path: "packages/demo/app/test/mesh.ts" },
		]);
	});

	it("rule 6 refuses a removed environment variable in code, workflows, devcontainer and deploy", () => {
		expect(found("rule-6")).toEqual([
			{ rule: 6, path: ".devcontainer/devcontainer.json" },
			{ rule: 6, path: ".github/workflows/ci.yml" },
			{ rule: 6, path: "deploy/fleet/host.env" },
			{ rule: 6, path: "packages/demo/app/scripts/run.sh" },
			{ rule: 6, path: "packages/demo/app/src/env.ts" },
			{ rule: 6, path: "packages/demo/app/src/env.ts" },
		]);
		const details = scanVocabulary(join(fixtures, "rule-6")).map(
			(finding) => finding.detail,
		);
		expect(details.join("\n")).not.toContain("HOBO_CI_FLEET_ROUTESET");
		expect(details.join("\n")).not.toContain("HOBO_FLEET_HOME");
	});

	it("rule 6 refuses the mesh, NATS and fleet-state variables", () => {
		const name = (...parts: string[]) => ["HOBO", "CI", ...parts].join("_");
		const dir = mkdtempSync(join(tmpdir(), "fleet-vocabulary-rule-6-"));
		try {
			mkdirSync(join(dir, "packages", "demo", "app", "src"), {
				recursive: true,
			});
			writeFileSync(
				join(dir, "packages", "demo", "app", "src", "env.ts"),
				[
					`export const a = process.env.${name("MESH", "URL")};`,
					`export const b = process.env.${name("NATS", "CREDS")};`,
					`export const c = process.env.${name("FLEET", "STATE")};`,
					`export const d = process.env.${name("FLEET", "STATEFUL")};`,
				].join("\n"),
			);
			expect(
				scanVocabulary(dir).map(({ rule, line }) => ({ rule, line })),
			).toEqual([
				{ rule: 6, line: 1 },
				{ rule: 6, line: 2 },
				{ rule: 6, line: 3 },
			]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rule 7 refuses a path a lane deletes that still exists", () => {
		expect(found("rule-7")).toEqual([
			{ rule: 7, path: "packages/internal/ci/core/src/mesh" },
			{ rule: 7, path: "scripts/ci/load-fleet-capacity.mts" },
		]);
	});

	it("rule 8 refuses the former backend-fleet package and @hobo/ci-core/mesh as specifiers, dependencies and workflow filters", () => {
		expect(found("rule-8")).toEqual([
			{ rule: 8, path: ".github/workflows/test.yml" },
			{ rule: 8, path: "packages/demo/app/package.json" },
			{ rule: 8, path: "packages/demo/app/src/routing.ts" },
			{ rule: 8, path: "packages/demo/app/src/routing.ts" },
		]);
	});

	it("rule 9 refuses an exported Fleet/fleet/FLEET_ name outside the fleet packages and the allowlist", () => {
		const nine = scanVocabulary(join(fixtures, "rule-9"));
		expect(nine.map(({ rule, path, name }) => ({ rule, path, name }))).toEqual(
			expect.arrayContaining([
				{ rule: 9, path: "packages/demo/app/src/fleet.ts", name: "fleetPlan" },
				{ rule: 9, path: "packages/demo/app/src/fleet.ts", name: "FleetThing" },
				{
					rule: 9,
					path: "packages/demo/app/src/fleet.ts",
					name: "FleetMember",
				},
				{
					rule: 9,
					path: "packages/demo/app/src/fleet.ts",
					name: "FleetHolder",
				},
				{
					rule: 9,
					path: "packages/demo/app/src/fleet.ts",
					name: "FLEET_LIMIT",
				},
				{ rule: 9, path: "scripts/mode.mts", name: "fleetMode" },
			]),
		);
		expect(nine).toHaveLength(6);
	});

	it("allows only the named exports from a name-scoped entry", () => {
		const tree = mkdtempSync(join(tmpdir(), "fleet-vocabulary-names-"));
		try {
			const src = join(tree, "packages/demo/app/src");
			mkdirSync(src, { recursive: true });
			writeFileSync(
				join(src, "generated.ts"),
				"export type FleetId = string;\nexport type FleetOther = string;\n",
			);
			const allow = join(tree, "allow.json");
			writeFileSync(
				allow,
				JSON.stringify([
					{
						rule: 9,
						path: "packages/demo/app/src/generated.ts",
						names: ["FleetId"],
						reason: "fixture",
					},
				]),
			);
			expect(scanVocabulary(tree, allow).map(({ name }) => name)).toEqual([
				"FleetOther",
			]);
		} finally {
			rmSync(tree, { recursive: true, force: true });
		}
	});

	it("accepts a tree with nothing to find", () => {
		expect(found("clean")).toEqual([]);
	});
});

describe("fleet:vocabulary command", () => {
	function cli(tree: string) {
		return spawnSync(
			process.execPath,
			[
				join(repoRoot, "scripts/checks/fleet-vocabulary.mts"),
				`--root=${join(fixtures, tree)}`,
				"--json",
			],
			{ cwd: repoRoot, encoding: "utf8" },
		);
	}

	it("exits 1 and reports the findings as JSON when a rule refuses", () => {
		const result = cli("rule-5");
		expect(result.status).toBe(1);
		const report: { findings: VocabularyFinding[] } = JSON.parse(result.stdout);
		expect(report.findings.map((finding) => finding.rule)).toEqual([5, 5]);
		expect(result.stderr).toContain("rule 5");
	});

	it("exits 0 on a clean tree", () => {
		const result = cli("clean");
		expect(result.stderr).toBe("");
		expect(result.status).toBe(0);
	});
});

describe("fleet:vocabulary allowlist", () => {
	it("starts with exactly the entries of the rules table", () => {
		const allow: Array<{ rule: number; path: string; reason: string }> =
			JSON.parse(
				readFileSync(
					join(repoRoot, "scripts/checks/fleet-vocabulary-allow.json"),
					"utf8",
				),
			);
		expect(allow.map(({ rule, path }) => ({ rule, path }))).toEqual([
			{ rule: 1, path: "packages/internal/fleet/nats/**" },
			{ rule: 2, path: "packages/internal/fleet/p2p/**" },
			{ rule: 3, path: "packages/internal/fleet/core/src/**" },
			{ rule: 4, path: "packages/internal/fleet/core/data-models/**" },
			{
				rule: 9,
				path: "packages/internal/ci/core/src/_generated/cue/ci/types.ts",
			},
			{
				rule: 9,
				path: "packages/internal/ci/core/src/_generated/cue/ci/validate.ts",
			},
			{ rule: 9, path: "packages/internal/economics/backend-routing/src/**" },
			{ rule: 9, path: "packages/internal/data/postgres/src/fleet/**" },
			{
				rule: 9,
				path: "packages/internal/providers/ci/gh-actions/src/jit-runner-fleet-recovery.ts",
			},
			{ rule: 9, path: "apps/cli/src/ci-fleet-caches.ts" },
			{
				rule: 9,
				path: "packages/internal/providers/iac/alchemy/src/cluster/index.ts",
			},
			{ rule: 9, path: "apps/cli/src/fleet-command.ts" },
			{ rule: 9, path: "scripts/ci/route-runner.mts" },
			{
				rule: 6,
				path: "packages/internal/providers/ci/gh-actions/src/runner-routing.ts",
			},
			{
				rule: 9,
				path: "packages/internal/providers/ci/gh-actions/src/_generated/cue/ghactions/types.ts",
			},
			{
				rule: 9,
				path: "packages/internal/providers/ci/gh-actions/src/_generated/cue/ghactions/validate.ts",
			},
			{
				rule: 9,
				path: "packages/internal/providers/iac/alchemy/src/domain/backend-routing/FleetAssignment.aggregate.ts",
			},
			{
				rule: 9,
				path: "packages/internal/providers/iac/alchemy/src/domain/backend-routing/ids.ts",
			},
			{
				rule: 9,
				path: "packages/internal/providers/iac/alchemy/src/domain/backend-routing/index.ts",
			},
			{
				rule: 9,
				path: "packages/internal/providers/iac/alchemy/src/domain/backend-routing/model.ts",
			},
			{
				rule: 9,
				path: "packages/internal/providers/identity/fleet-signin/src/index.ts",
			},
			{
				rule: 9,
				path: "packages/internal/providers/runtime/effect-cluster/src/index.ts",
			},
		]);
		for (const entry of allow) expect(entry.reason.length).toBeGreaterThan(0);
	});
});

describe("matchesGlob", () => {
	it("reads * as one path segment and ** as any depth", () => {
		expect(matchesGlob("packages/a/src/x.ts", "packages/*/src/**")).toBe(true);
		expect(matchesGlob("packages/a/b/src/x.ts", "packages/*/src/**")).toBe(
			false,
		);
		expect(matchesGlob("packages/a/b/c.proto", "packages/**/*.proto")).toBe(
			true,
		);
		expect(matchesGlob("packages/c.proto", "packages/**/*.proto")).toBe(true);
		expect(
			matchesGlob(
				"packages/internal/fleet/nats/x",
				"packages/internal/fleet/**",
			),
		).toBe(true);
		expect(
			matchesGlob("packages/fleet-nats/x", "packages/internal/fleet/**"),
		).toBe(false);
	});
});
