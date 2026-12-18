import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
	copyFileSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	bucketCost,
	changedFiles,
	elevated,
	estimateFabricExecution,
	globToRegExp,
	LANE_BUDGET_SECONDS,
	type Lane,
	laneEnv,
	loadLanes,
	MAX_BUCKETS,
	matchesAny,
	overBudget,
	packBuckets,
	parseLane,
	plan,
	RUN_LIMIT_SECONDS,
	runLanes,
	shellScope,
} from "../ci/ci-lanes.mts";
import { skipProviderPush } from "../ci/provider-push.mts";
import { testRunner } from "./support/test-runner.ts";

const { describe, it } = await testRunner();

type LaneSpec = Partial<Omit<Lane, "needs">> &
	Readonly<{ needs?: Partial<Lane["needs"]> }>;

function lane(id: string, extra: LaneSpec = {}): Lane {
	return parseLane(
		JSON.stringify({
			id,
			events: ["pull_request", "merge_group"],
			seconds: 60,
			...extra,
		}),
		`${id}.json`,
	);
}

const always = () => ({ needed: true, reason: "" });

describe("ci-lanes globs", () => {
	it("matches GitHub paths-filter semantics, dotfiles included", () => {
		assert.ok(matchesAny(".github/workflows/a.yml", [".github/**"]));
		assert.ok(
			matchesAny("packages/internal/core/x/y.ts", [
				"packages/internal/*/core/**",
				"packages/internal/core/**",
			]),
		);
		assert.ok(!matchesAny("packages/core.ts", ["packages/internal/*/core/**"]));
		assert.ok(matchesAny("pnpm-workspace.yaml", ["pnpm-workspace.yaml"]));
		assert.ok(matchesAny("apps/cli/package.json", ["apps/*/package.json"]));
		assert.ok(
			!matchesAny("apps/cli/src/package.json", ["apps/*/package.json"]),
		);
		assert.ok(matchesAny("a/b.md", ["**/*.md"]));
		assert.ok(matchesAny("b.md", ["**/*.md"]));
		assert.ok(!matchesAny("docs/a.md", ["docs/**", "!docs/*.md"]));
		assert.ok(globToRegExp("x/{a,b}.ts").test("x/b.ts"));
	});
});

describe("ci-lanes planning", () => {
	it("retains emulator inputs except isolated root typecheck dependencies", () => {
		const ids = ["aws-emulator", "cloudflare-workerd", "cloudflare-container"];
		const lanes = loadLanes().filter(
			(lane) => ids.includes(lane.id) || lane.id === "release-contract",
		);
		const base = { tasks: { "//#typecheck:root": { dependsOn: ["a#build"] } } };
		const head = {
			tasks: { "//#typecheck:root": { dependsOn: ["a#build", "b#build"] } },
		};
		const selected = (next: string | undefined, extra: string[] = []) =>
			plan({
				lanes,
				event: "pull_request",
				changed: ["turbo.json", ...extra],
				readRootFile: (_, side) =>
					side === "base" ? JSON.stringify(base) : next,
				attestedJobs: [],
				scope: always,
				targetSeconds: 480,
				maxBuckets: 16,
				cpus: 4,
			}).planned;
		const read = (_: string, side: string) =>
			JSON.stringify(side === "base" ? base : head);
		for (const lane of lanes) {
			const turbo = ["turbo.json"];
			assert.equal(
				skipProviderPush(lane, [...turbo, "docs/ci/lanes.md"], read),
				ids.includes(lane.id),
				lane.id,
			);
			for (const changed of [
				null,
				[],
				["docs/ci/lanes.md"],
				[...turbo, "pnpm-lock.yaml"],
				[...turbo, `.github/workflows/${lane.id}.yml`],
			]) {
				assert.equal(skipProviderPush(lane, changed, read), false, lane.id);
			}
			assert.equal(
				skipProviderPush(lane, turbo, () => undefined),
				false,
			);
			assert.equal(
				skipProviderPush(lane, turbo, (_, side) =>
					side === "base"
						? JSON.stringify(base)
						: JSON.stringify({ ...head, globalEnv: ["X"] }),
				),
				false,
			);
		}
		assert.deepEqual(selected(JSON.stringify(head)), ["release-contract"]);
		for (const result of [
			selected(undefined),
			selected("{"),
			selected(JSON.stringify({ ...head, globalEnv: ["X"] })),
			selected(
				JSON.stringify({
					tasks: { ...head.tasks, build: { outputs: ["dist/**"] } },
				}),
			),
			selected(JSON.stringify(head), [
				"packages/internal/core/kernel/src/index.ts",
			]),
		])
			for (const id of ids) assert.ok(result.includes(id), id);
	});

	it("distinguishes CLI consumers from shared pricing and emulator inputs", () => {
		const ids = [
			"pricing-gate",
			"aws-emulator",
			"cloudflare-container",
			"cloudflare-workerd",
		];
		const lanes = loadLanes().filter(
			(lane) => ids.includes(lane.id) || lane.id === "workspace-tests",
		);
		const cli = "packages/internal/core/commands/src/agent-docs/generate.ts";
		const chosen = (changed: string[] | null) =>
			plan({
				lanes,
				event: "pull_request",
				changed,
				attestedJobs: [],
				scope: always,
				targetSeconds: 480,
				maxBuckets: 16,
				cpus: 4,
			}).planned.map((id) => id.split(":")[0]);
		const docs = chosen([
			cli,
			"apps/site/public/llms.txt",
			"scripts/release/stage-sdk-artifacts.mts",
		]);
		assert.ok(docs.includes("workspace-tests"));
		for (const id of ids) {
			assert.ok(!docs.includes(id), id);
			for (const changed of [
				null,
				[cli, "packages/internal/core/kernel/src/index.ts"],
				[cli, "packages/internal/providers/iac/alchemy/src/index.ts"],
				[cli, "packages/internal/core/commands/package.json"],
			])
				assert.ok(chosen(changed).includes(id), id);
		}
	});
	it("forecasts the serialized and batched work on the actual Fabric runner", () => {
		const specs = [
			lane("state-machine-verification", { seconds: 23, turbo: true }),
			lane("workspace-tests", { seconds: 10, turbo: true }),
			lane("scripts-tests", { seconds: 7, turbo: true }),
			lane("pricing-models", { seconds: 29 }),
			lane("actions-lock", { seconds: 4 }),
		];
		const lanes = new Map(specs.map((spec) => [spec.id, spec]));
		const list = [
			"state-machine-verification:0/1",
			"scripts-tests:0/1",
			"workspace-tests:0/3",
			"workspace-tests:1/3",
			"workspace-tests:2/3",
			"pricing-models:0/2",
			"pricing-models:1/2",
			"actions-lock",
		];
		assert.deepEqual(
			estimateFabricExecution({ list, lanes, workers: 2, workspaceWorkers: 2 }),
			{ seconds: 50, serial: 50, independent: 33 },
		);
		assert.deepEqual(
			estimateFabricExecution({
				list: list.filter((id) => !id.startsWith("workspace-tests:")),
				lanes,
				workers: 2,
				workspaceWorkers: 2,
			}),
			{ seconds: 33, serial: 30, independent: 33 },
		);
	});

	it("coalesces in-process test and proof runners without changing the reusable bucket plan", () => {
		const dir = mkdtempSync(join(tmpdir(), "ci-lanes-plan-"));
		try {
			for (const name of [
				"state-machine-verification.json",
				"release-integration.json",
			]) {
				copyFileSync(
					new URL(`../ci/lanes/${name}`, import.meta.url),
					join(dir, name),
				);
			}
			const integrationPath = join(dir, "release-integration.json");
			const integration = JSON.parse(readFileSync(integrationPath, "utf8"));
			integration.events = ["workflow_dispatch"];
			integration.shards = 4;
			writeFileSync(integrationPath, JSON.stringify(integration));
			const planWith = (...options: string[]) => {
				const result = spawnSync(
					process.execPath,
					[
						fileURLToPath(new URL("../ci/ci-lanes.mts", import.meta.url)),
						"plan",
						"--event=workflow_dispatch",
						"--base=",
						`--dir=${dir}`,
						...options,
					],
					{ encoding: "utf8" },
				);
				assert.equal(result.status, 0, result.stderr);
				return JSON.parse(result.stdout).planned;
			};
			assert.deepEqual(planWith(), [
				"release-integration:0/4",
				"release-integration:1/4",
				"release-integration:2/4",
				"release-integration:3/4",
				"state-machine-verification:0/3",
				"state-machine-verification:1/3",
				"state-machine-verification:2/3",
			]);
			assert.deepEqual(
				planWith("--coalesce-state-machines", "--coalesce-release-integration"),
				["release-integration:0/1", "state-machine-verification:0/1"],
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("drops lanes for other events, unmatched paths, attested jobs and a no from scope", () => {
		const result = plan({
			lanes: [
				lane("a"),
				lane("b", { events: ["merge_group"] }),
				lane("c", { paths: ["packages/internal/economics/**"] }),
				lane("d", { jobs: ["secret-scan"] }),
				lane("e"),
			],
			event: "pull_request",
			changed: ["docs/x.md"],
			attestedJobs: ["secret-scan"],
			scope: (l) =>
				l.id === "e" ? { needed: false, reason: "nope" } : always(),
			targetSeconds: 240,
			maxBuckets: 6,
			cpus: 4,
		});
		assert.deepEqual(result.planned, ["a"]);
		assert.deepEqual(
			result.skipped.map((s) => s.id),
			["c", "d", "e"],
		);
	});

	it("leaves private provider tests to the workspace while keeping applicable emulators and falling back on uncertainty", () => {
		const ids = [
			"workspace-tests",
			"pricing-gate",
			"aws-emulator",
			"cloudflare-container",
			"cloudflare-workerd",
		];
		const selected = (changed: string[], workspace = true) =>
			plan({
				lanes: ids.map((id) => lane(id)),
				event: "pull_request",
				changed,
				attestedJobs: [],
				scope: (item) =>
					item.id === "workspace-tests" && !workspace
						? { needed: false, reason: "empty" }
						: always(),
				targetSeconds: 240,
				maxBuckets: 6,
				cpus: 4,
			}).planned;
		const fixture =
			"packages/internal/providers/runtime/rivet/test/fixtures/durable-topic-bus-conformance.ts";
		const aws = "packages/internal/providers/cloud/aws-yard";
		const cf = "packages/internal/providers/cloud/cloudflare-yard";
		const workflow = ".github/workflows/aws-emulator.yml";
		assert.deepEqual(selected([workflow]), ids);
		assert.deepEqual(
			selected([
				workflow,
				`${aws}/vitest.config.ts`,
				`${aws}/README.md`,
				`${aws}/test/deadline-clock.ts`,
				`${aws}/test/run-official-aws-emulator.mts`,
			]),
			["workspace-tests", "aws-emulator"],
		);
		assert.deepEqual(selected([`${cf}/README.md`, `${cf}/vitest.config.ts`]), [
			"workspace-tests",
			"cloudflare-container",
			"cloudflare-workerd",
		]);
		assert.deepEqual(
			selected([workflow, `${cf}/vitest.config.ts`]),
			ids.filter((id) => id !== "pricing-gate"),
		);
		assert.deepEqual(
			selected([`${cf}/vitest.config.ts`, "vitest.config.ts"]),
			ids,
		);
		assert.deepEqual(selected([fixture]), ["workspace-tests"]);
		assert.deepEqual(selected([fixture], false), ids.slice(1));
		assert.deepEqual(
			selected([
				fixture,
				"packages/internal/providers/runtime/rivet/src/index.ts",
			]),
			ids,
		);
		assert.deepEqual(
			selected([
				"packages/internal/providers/runtime/rivet/test/deleted.test.ts",
			]),
			ids,
		);
		assert.deepEqual(
			selected([
				"packages/internal/providers/cloud/aws-yard/test/aws-support-exports.test.ts",
			]),
			["workspace-tests", "aws-emulator"],
		);
		assert.deepEqual(
			selected([
				"packages/internal/providers/cloud/cloudflare-yard/test/cloudflare-support-report.test.ts",
			]),
			["workspace-tests", "cloudflare-container", "cloudflare-workerd"],
		);
	});

	it("plans every lane when the base is unknown, and only the shards scope chose", () => {
		const result = plan({
			lanes: [lane("w", { shards: 8, paths: ["packages/**"] })],
			event: "pull_request",
			changed: null,
			attestedJobs: [],
			scope: () => ({ needed: true, shards: [0, 3, 9], reason: "" }),
			targetSeconds: 240,
			maxBuckets: 6,
			cpus: 4,
		});
		assert.deepEqual(result.planned, ["w:0/2", "w:3/2"]);
	});

	it("packs small lanes into one bucket and gives privileged lanes their own job", () => {
		const result = plan({
			lanes: [
				lane("a", { seconds: 30 }),
				lane("b", { seconds: 20, needs: { java: true } }),
				lane("c", { seconds: 40, turbo: true }),
				lane("p", { privileged: { permissions: { packages: "write" } } }),
			],
			event: "pull_request",
			changed: ["x"],
			attestedJobs: [],
			scope: always,
			targetSeconds: 240,
			maxBuckets: 6,
			cpus: 4,
		});
		assert.equal(result.buckets.length, 1);
		assert.equal(result.buckets[0]?.java, true);
		assert.equal(result.buckets[0]?.install, true);
		assert.deepEqual(
			result.privileged.map((b) => b.lanes),
			["p"],
		);
		assert.equal(result.privileged[0]?.permissions, '{"packages":"write"}');
	});

	it("keeps read-only package lanes in the standard buckets", () => {
		const result = plan({
			lanes: [
				lane("pull", {
					privileged: { permissions: { contents: "read", packages: "read" } },
				}),
				lane("push", {
					privileged: { permissions: { contents: "read", packages: "write" } },
				}),
			],
			event: "pull_request",
			changed: ["x"],
			attestedJobs: [],
			scope: always,
			targetSeconds: 240,
			maxBuckets: 3,
			cpus: 4,
		});
		assert.deepEqual(
			result.buckets.map((b) => b.lanes),
			["pull"],
		);
		assert.deepEqual(
			result.privileged.map((b) => b.lanes),
			["push"],
		);
		assert.equal(
			elevated(
				lane("oidc", { privileged: { permissions: { "id-token": "write" } } }),
			),
			true,
		);
	});

	it("asks a GitHub-hosted relay for every bucket with a Docker lane and a Linux relay for the rest", () => {
		const result = plan({
			lanes: [
				lane("plain", { seconds: 200 }),
				lane("engine", { seconds: 200, needs: { docker: true } }),
				lane("push", {
					needs: { docker: true },
					privileged: { permissions: { packages: "write" } },
				}),
			],
			event: "pull_request",
			changed: ["x"],
			attestedJobs: [],
			scope: always,
			targetSeconds: 240,
			maxBuckets: 3,
			cpus: 1,
		});
		assert.deepEqual(
			result.buckets.map((b) => [b.lanes, b.relay]),
			[
				["engine", { github: "ubuntu-latest" }],
				["plain", { os: "linux" }],
			],
		);
		assert.deepEqual(result.privileged[0]?.relay, { github: "ubuntu-latest" });
		const mixed = plan({
			lanes: [lane("plain"), lane("engine", { needs: { docker: true } })],
			event: "pull_request",
			changed: ["x"],
			attestedJobs: [],
			scope: always,
			targetSeconds: 240,
			maxBuckets: 1,
			cpus: 4,
		});
		assert.deepEqual(
			mixed.buckets.map((b) => [b.lanes, b.relay]),
			[["engine,plain", { github: "ubuntu-latest" }]],
		);
	});

	it("keeps Docker-free work eligible for non-GitHub providers when the same lanes would fit in one hosted bucket", () => {
		const result = plan({
			lanes: [
				lane("image", { seconds: 180, needs: { docker: true } }),
				lane("validate", { seconds: 105 }),
				lane("scripts", { seconds: 90 }),
				lane("aws-emulator", { seconds: 70, needs: { docker: true } }),
			],
			event: "pull_request",
			changed: ["x"],
			attestedJobs: [],
			scope: always,
			targetSeconds: 240,
			maxBuckets: 2,
			cpus: 2,
		});
		assert.deepEqual(
			result.buckets.map((bucket) => [bucket.lanes, bucket.relay]),
			[
				["image,aws-emulator", { github: "ubuntu-latest" }],
				["validate,scripts", { os: "linux" }],
			],
		);
	});

	it("keeps merge-group buckets inside the queue's check timeout", () => {
		const lanes = [lane("slow", { timeout_minutes: 45 })];
		const input = {
			lanes,
			changed: ["x"],
			attestedJobs: [],
			scope: always,
			targetSeconds: 240,
			maxBuckets: 3,
			cpus: 4,
		};
		assert.equal(
			plan({ ...input, event: "pull_request" }).buckets[0]?.timeout,
			50,
		);
		assert.equal(
			plan({
				...input,
				lanes: [lane("slow", { timeout_minutes: 45, events: ["merge_group"] })],
				event: "merge_group",
			}).buckets[0]?.timeout,
			45,
		);
	});

	it("runs every privileged lane in one job with the widest permission each needs, and unions preflight tools", () => {
		const result = plan({
			lanes: [
				lane("img", {
					privileged: { permissions: { contents: "read", packages: "write" } },
				}),
				lane("pull", {
					privileged: {
						permissions: { contents: "read", "id-token": "write" },
					},
				}),
				lane("scan", { needs: { tools: ["z3", "betterleaks"] } }),
			],
			event: "pull_request",
			changed: ["x"],
			attestedJobs: [],
			scope: always,
			targetSeconds: 240,
			maxBuckets: 6,
			cpus: 4,
		});
		assert.equal(result.privileged.length, 1);
		assert.equal(result.privileged[0]?.lanes, "img,pull");
		assert.equal(
			result.privileged[0]?.permissions,
			'{"contents":"read","packages":"write","id-token":"write"}',
		);
		assert.equal(result.buckets[0]?.tools, "betterleaks z3");
	});

	it("never exceeds the bucket cap and serializes turbo lanes in the cost", () => {
		const runs = Array.from({ length: 30 }, (_, i) => ({
			lane: lane(`l${i}`, { seconds: 300, turbo: i % 2 === 0 }),
		}));
		const buckets = packBuckets(runs, 240, 5, 4);
		assert.ok(buckets.length <= 5);
		assert.equal(buckets.flat().length, 30);
		assert.equal(
			bucketCost(
				[
					{ lane: lane("t1", { seconds: 50, turbo: true }) },
					{ lane: lane("t2", { seconds: 50, turbo: true }) },
				],
				4,
			),
			100,
		);
		assert.equal(
			bucketCost(
				[
					{ lane: lane("n1", { seconds: 50 }) },
					{ lane: lane("n2", { seconds: 50 }) },
				],
				4,
			),
			50,
		);
	});
});

describe("ci-lanes environment", () => {
	it("keeps required validation but skips diff-driven lanes for a resolved empty merge-group diff", () => {
		const base = spawnSync("git", ["rev-parse", "HEAD"], {
			encoding: "utf8",
		}).stdout.trim();
		const all = loadLanes("scripts/ci/lanes");
		const makePlan = (groupBase: string) =>
			plan({
				lanes: all,
				event: "merge_group",
				changed: changedFiles(groupBase),
				attestedJobs: [],
				scope: always,
				targetSeconds: LANE_BUDGET_SECONDS,
				maxBuckets: MAX_BUCKETS,
				cpus: 4,
			});
		assert.deepEqual(makePlan(base).planned, [
			"actions-lock",
			"artifact-trust",
			"pr-gate-validation",
			"secret-scan",
		]);
		const fallback = new Set(
			makePlan("f".repeat(40)).planned.map((id) => id.split(":")[0]),
		);
		assert.equal(fallback.has("scripts-tests"), false);
		for (const id of ["workspace-tests", "release-integration"])
			assert.ok(fallback.has(id), id);
	});

	it("reuses only the shared PR lanes and only on merge groups", () => {
		const verified = spawnSync("git", ["rev-parse", "HEAD"], {
			encoding: "utf8",
		}).stdout.trim();
		assert.match(verified, /^[0-9a-f]{40}$/u);
		const mergeGroup = {
			CI_BASE: "previous",
			CI_VERIFIED_PR_BASE: verified,
			EVENT_NAME: "merge_group",
		};
		const pullRequest = { ...mergeGroup, EVENT_NAME: "pull_request" };
		const noScopeScripts = mkdtempSync(join(tmpdir(), "hobo-proven-lanes-"));
		try {
			const scope = shellScope(noScopeScripts, mergeGroup);
			const reused = ["scripts-tests", "workspace-tests"];
			for (const id of reused) {
				assert.equal(scope(lane(id)).needed, false);
				assert.equal(laneEnv(mergeGroup, lane(id)).CI_BASE, verified);
				assert.equal(laneEnv(pullRequest, lane(id)).CI_BASE, "previous");
			}
			for (const id of [
				"pr-gate-validation",
				"actions-lock",
				"release-contract",
			]) {
				assert.equal(scope(lane(id)).needed, true);
				assert.equal(laneEnv(mergeGroup, lane(id)).CI_BASE, "previous");
			}
			const missingProof = shellScope(noScopeScripts, {
				...mergeGroup,
				CI_VERIFIED_PR_BASE: "f".repeat(40),
			});
			assert.equal(missingProof(lane("workspace-tests")).needed, true);
		} finally {
			rmSync(noScopeScripts, { recursive: true, force: true });
		}
	});

	it("hands job tokens only to lanes that declare them", () => {
		const base = { RUN_TOKEN: "job", PATH: "/bin" };
		assert.deepEqual(Object.keys(laneEnv(base, lane("plain"))), ["PATH"]);
		assert.deepEqual(
			Object.keys(laneEnv(base, lane("gh", { needs: { github_token: true } }))),
			["RUN_TOKEN", "PATH"],
		);
	});
});

describe("ci-lanes runner", () => {
	it("starts the longest independent lane first without reordering shared-output lanes", async () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-ci-lane-order-"));
		try {
			const log = join(dir, "order");
			for (const id of ["short", "long"]) {
				writeFileSync(
					join(dir, `${id}.json`),
					JSON.stringify({ id, events: ["merge_group"] }),
				);
				writeFileSync(
					join(dir, `${id}.sh`),
					`printf '%s\\n' "$LANE_ID" >> "${log}"\n`,
				);
			}
			for (const [isTurbo, expected] of [
				[() => false, ["long", "short"]],
				[() => true, ["short", "long"]],
			] as const) {
				writeFileSync(log, "");
				const results = await runLanes(
					["short", "long"],
					dir,
					dir,
					1,
					isTurbo,
					false,
					{ estimate: (id) => (id === "long" ? 200 : 1) },
				);
				assert.ok(results.every(({ status }) => status === "passed"));
				assert.deepEqual(
					readFileSync(log, "utf8").trim().split("\n"),
					expected,
				);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("uses only this PR's completed workspace report for the pricing suite", async () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-suite-"));
		const event = process.env.EVENT_NAME;
		const filters = process.env.HOBO_PRICING_EXCLUSIONS;
		try {
			process.env.HOBO_PRICING_EXCLUSIONS = "--filter=!*";
			for (const id of ["pricing-gate", "workspace-tests"])
				writeFileSync(
					join(dir, `${id}.json`),
					JSON.stringify({ id, events: ["pull_request"], turbo: true }),
				);
			const valid = "@hobo/core\n*\n@hobo/a --only\n";
			for (const [name, report, code, expected] of [
				["pull_request", valid, 0, "--filter=!@hobo/core"],
				["pull_request", valid, 1, ""],
				["pull_request", valid, 78, ""],
				["pull_request", "", 0, ""],
				["pull_request", "@hobo/core", 0, ""],
				["merge_group", valid, 0, ""],
			] as const) {
				process.env.EVENT_NAME = name;
				writeFileSync(
					join(dir, "workspace-tests.sh"),
					`if [[ "$HOBO_REPORT_WORKSPACE_SUITES" == 1 ]]; then printf '%s' '${report}' >&3; fi\nexit ${code}\n`,
				);
				writeFileSync(
					join(dir, "pricing-gate.sh"),
					`test "$HOBO_PRICING_EXCLUSIONS" = "${expected}"\n`,
				);
				const runs = await runLanes(
					["workspace-tests:0/1", "pricing-gate:0/2"],
					dir,
					dir,
					1,
					() => true,
					true,
				);
				assert.equal(runs[1]?.code, 0);
			}
		} finally {
			if (event === undefined) delete process.env.EVENT_NAME;
			else process.env.EVENT_NAME = event;
			if (filters === undefined) delete process.env.HOBO_PRICING_EXCLUSIONS;
			else process.env.HOBO_PRICING_EXCLUSIONS = filters;
			rmSync(dir, { recursive: true, force: true });
		}
	});
	it("only reuses a successful Rivet provider shard from this PR", async () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-rivet-coverage-"));
		const event = process.env.EVENT_NAME;
		try {
			for (const id of ["pricing-gate", "workspace-tests"]) {
				writeFileSync(
					join(dir, `${id}.json`),
					JSON.stringify({ id, events: ["pull_request"], turbo: true }),
				);
			}
			const workspace = "workspace-tests:0/1";
			const checks = ["pricing-gate:0/2", "pricing-gate:1/2"];
			for (const [name, count, code, expected] of [
				["pull_request", 2, 0, "1"],
				["pull_request", 1, 0, ""],
				["pull_request", 2, 78, ""],
				["pull_request", 2, 1, ""],
				["merge_group", 2, 0, ""],
			] as const) {
				process.env.EVENT_NAME = name;
				writeFileSync(
					join(dir, "pricing-gate.sh"),
					`if [ "$LANE_SHARD" = 1 ]; then exit ${code}; fi\n`,
				);
				writeFileSync(
					join(dir, "workspace-tests.sh"),
					`test "$HOBO_PRICING_RIVET_PASSED" = "${expected}"\n`,
				);
				const results = await runLanes(
					[workspace, ...checks.slice(0, count)],
					dir,
					dir,
					2,
					() => true,
					true,
				);
				assert.equal(results.find((r) => r.id === workspace)?.code, 0);
				assert.equal(
					results.some((r) => r.status === "failed"),
					code === 1,
				);
			}
		} finally {
			if (event === undefined) delete process.env.EVENT_NAME;
			else process.env.EVENT_NAME = event;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("keeps the gate in the plan and reports a failed workspace batch for every member", async () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-batched-lanes-"));
		try {
			for (const id of ["workspace-tests", "pr-gate-validation"]) {
				writeFileSync(
					join(dir, `${id}.json`),
					JSON.stringify({ id, events: ["merge_group"], turbo: true }),
				);
			}
			writeFileSync(
				join(dir, "workspace-tests.sh"),
				'test "$WORKSPACE_SHARD_BATCH" = "0,1/2" || exit 9\nexit 7\n',
			);
			writeFileSync(
				join(dir, "pr-gate-validation.sh"),
				'test -z "$WORKSPACE_SHARD_BATCH"\n',
			);
			const results = await runLanes(
				["workspace-tests:0/2", "workspace-tests:1/2", "pr-gate-validation"],
				dir,
				join(dir, "out"),
				4,
				() => true,
				true,
			);
			assert.deepEqual(
				results.map(({ id, code }) => [id, code]),
				[
					["workspace-tests:0/2", 7],
					["workspace-tests:1/2", 7],
					["pr-gate-validation", 0],
				],
			);
			writeFileSync(
				join(dir, "workspace-tests.sh"),
				'test "$WORKSPACE_SHARD_BATCH" = "0/1" || exit 9\n',
			);
			const single = await runLanes(
				["workspace-tests:0/1"],
				dir,
				join(dir, "single"),
				4,
				() => true,
				true,
			);
			assert.deepEqual(
				single.map(({ code }) => code),
				[0],
			);
			writeFileSync(
				join(dir, "workspace-tests.sh"),
				'test "$WORKSPACE_SHARD_BATCH" = "0,1/2" || exit 9\nexit 7\n',
			);
			const gated = await runLanes(
				["workspace-tests:0/2", "workspace-tests:1/2", "pr-gate-validation"],
				dir,
				join(dir, "gated"),
				1,
				() => true,
				true,
				{ stopOnFailure: true },
			);
			assert.deepEqual(
				gated.map(({ id, code }) => [id, code]),
				[
					["workspace-tests:0/2", 7],
					["workspace-tests:1/2", 7],
				],
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	it("runs lanes concurrently, keeps turbo lanes serial, and reports exit 78 as not needed", async () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-lanes-"));
		try {
			const write = (id: string, body: string, turbo = false) => {
				writeFileSync(
					join(dir, `${id}.json`),
					JSON.stringify({ id, events: ["pull_request"], turbo }),
				);
				writeFileSync(join(dir, `${id}.sh`), `set -euo pipefail\n${body}\n`);
			};
			write(
				"ok",
				'test -d "$LANE_TMP" && test -d "$LANE_ARTIFACTS" && case "$JAVA_TOOL_OPTIONS" in *"-Djava.io.tmpdir=$LANE_TMP") echo fine ;; *) exit 9 ;; esac',
			);
			write("skip", "exit 78");
			write("bad", "exit 3");
			write("shard", 'test "$LANE_SHARD" = 1 && test "$LANE_SHARDS" = 4');
			write(
				"t1",
				'mkdir "$LANE_TMP/../lock" && sleep 0.2 && rmdir "$LANE_TMP/../lock"',
				true,
			);
			write(
				"t2",
				'mkdir "$LANE_TMP/../lock" && sleep 0.2 && rmdir "$LANE_TMP/../lock"',
				true,
			);
			const lanes = new Map(loadLanes(dir).map((l) => [l.id, l]));
			const results = await runLanes(
				["ok", "skip", "bad", "shard:1/4", "t1", "t2"],
				dir,
				join(dir, "out"),
				4,
				(run) => lanes.get(run.split(":")[0] ?? "")?.turbo === true,
			);
			const byId = Object.fromEntries(results.map((r) => [r.id, r.status]));
			assert.deepEqual(byId, {
				ok: "passed",
				skip: "not-needed",
				bad: "failed",
				"shard:1/4": "passed",
				t1: "passed",
				t2: "passed",
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("writes a failed lane's whole log and its error line before exiting", async () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-lanes-"));
		try {
			writeFileSync(
				join(dir, "loud.json"),
				JSON.stringify({ id: "loud", events: ["pull_request"] }),
			);
			writeFileSync(
				join(dir, "loud.sh"),
				'for i in $(seq 1 4000); do printf "line %05d %0100d\\n" "$i" 0; done\necho last-lane-line\nexit 1\n',
			);
			const child = spawn(
				process.execPath,
				[
					"--experimental-strip-types",
					"--no-warnings",
					fileURLToPath(new URL("../ci/ci-lanes.mts", import.meta.url)),
					"run",
					"--lanes=loud",
					`--dir=${dir}`,
					`--out=${join(dir, "out")}`,
				],
				{
					stdio: ["ignore", "pipe", "inherit"],
					env: { ...process.env, GITHUB_STEP_SUMMARY: join(dir, "summary") },
				},
			);
			const chunks: Buffer[] = [];
			for await (const chunk of child.stdout) chunks.push(chunk as Buffer);
			const code = await new Promise<number | null>((resolve) =>
				child.once("close", resolve),
			);
			const output = Buffer.concat(chunks).toString("utf8");
			assert.equal(code, 1);
			assert.match(output, /last-lane-line\n/u);
			assert.match(output, /::endgroup::\n/u);
			assert.match(output, /::error title=lane loud failed::/u);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("lane CLI output", () => {
	it("flushes the end of a large failed lane log before exiting", () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-lane-output-"));
		try {
			writeFileSync(join(dir, "large.json"), JSON.stringify(lane("large")));
			writeFileSync(
				join(dir, "large.sh"),
				"head -c 1048576 /dev/zero | tr '\\000' x\nprintf '\\nEND-OF-LANE-OUTPUT\\n'\nexit 3\n",
			);
			const result = spawnSync(
				process.execPath,
				[
					"--import",
					fileURLToPath(new URL("../lib/ts-loader.mts", import.meta.url)),
					"scripts/ci/ci-lanes.mts",
					"run",
					`--dir=${dir}`,
					"--lanes=large",
					`--out=${join(dir, "out")}`,
				],
				{ encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
			);
			assert.equal(result.status, 1);
			assert.ok(result.stdout.includes("END-OF-LANE-OUTPUT"));
			assert.ok(result.stdout.includes("large exited 3"));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("lane bucket packing", () => {
	const turboLanes = Array.from({ length: MAX_BUCKETS - 2 }, (_, i) =>
		lane(`t${i}`, { seconds: LANE_BUDGET_SECONDS, turbo: true }),
	);
	const budgeted = (lanes: readonly Lane[]) =>
		plan({
			lanes,
			event: "pull_request",
			changed: ["x"],
			attestedJobs: [],
			scope: always,
			targetSeconds: LANE_BUDGET_SECONDS,
			maxBuckets: MAX_BUCKETS,
			cpus: 4,
		});

	it("uses a default packing target below the end-to-end target", () => {
		assert.equal(RUN_LIMIT_SECONDS, 300);
		assert.ok(LANE_BUDGET_SECONDS < RUN_LIMIT_SECONDS);
	});

	it("opens as many buckets as the budget needs instead of stacking serial lanes", () => {
		const result = budgeted(turboLanes);
		assert.equal(result.buckets.length, MAX_BUCKETS - 2);
		assert.deepEqual(overBudget(result.buckets, LANE_BUDGET_SECONDS), []);
	});

	it("compares an oversized lane to the requested packing target", () => {
		const dir = mkdtempSync(join(tmpdir(), "ci-lanes-budget-"));
		try {
			writeFileSync(join(dir, "sample.json"), JSON.stringify(lane("sample")));
			const result = spawnSync(
				process.execPath,
				[
					fileURLToPath(new URL("../ci/ci-lanes.mts", import.meta.url)),
					"plan",
					"--event=pull_request",
					"--base=",
					"--target-seconds=45",
					`--dir=${dir}`,
				],
				{ encoding: "utf8" },
			);
			assert.equal(result.status, 0, result.stderr);
			assert.deepEqual(JSON.parse(result.stdout).planned, ["sample"]);
			assert.match(
				result.stderr,
				/60s of lanes, over the 45s bucket packing target/u,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("keeps a small change in one bucket", () => {
		const result = budgeted(turboLanes.slice(0, 1));
		assert.equal(result.buckets.length, 1);
	});

	it("packs lanes that fit together into the same bucket", () => {
		const result = budgeted(
			Array.from({ length: 6 }, (_, i) =>
				lane(`s${i}`, {
					seconds: Math.floor(LANE_BUDGET_SECONDS / 3),
					turbo: true,
				}),
			),
		);
		assert.equal(result.buckets.length, 2);
		assert.deepEqual(overBudget(result.buckets, LANE_BUDGET_SECONDS), []);
	});

	it("names a single lane that alone exceeds the budget", () => {
		const result = budgeted([
			lane("slow", { seconds: LANE_BUDGET_SECONDS + 60, turbo: true }),
		]);
		assert.deepEqual(
			overBudget(result.buckets, LANE_BUDGET_SECONDS).map((b) => b.lanes),
			["slow"],
		);
	});
});
