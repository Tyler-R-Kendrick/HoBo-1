import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	bucketCost,
	elevated,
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
} from "../ci/ci-lanes.mts";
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
			matchesAny("packages/core/x/y.ts", [
				"packages/*/core/**",
				"packages/core/**",
			]),
		);
		assert.ok(!matchesAny("packages/core.ts", ["packages/*/core/**"]));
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
	it("drops lanes for other events, unmatched paths, attested jobs and a no from scope", () => {
		const result = plan({
			lanes: [
				lane("a"),
				lane("b", { events: ["merge_group"] }),
				lane("c", { paths: ["packages/economics/**"] }),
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
				lane("scan", { needs: { tools: ["betterleaks"], python: true } }),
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
		assert.equal(result.buckets[0]?.tools, "betterleaks python");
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
				'test -d "$LANE_TMP" && test -d "$LANE_ARTIFACTS" && echo fine',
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
});

describe("the ten-minute run limit", () => {
	const turboLanes = Array.from({ length: MAX_BUCKETS - 2 }, (_, i) =>
		lane(`t${i}`, { seconds: 300, turbo: true }),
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

	it("leaves setup time inside ten minutes", () => {
		assert.equal(RUN_LIMIT_SECONDS, 600);
		assert.ok(LANE_BUDGET_SECONDS < RUN_LIMIT_SECONDS);
	});

	it("opens as many buckets as the budget needs instead of stacking serial lanes", () => {
		const result = budgeted(turboLanes);
		assert.equal(result.buckets.length, MAX_BUCKETS - 2);
		assert.deepEqual(overBudget(result.buckets, LANE_BUDGET_SECONDS), []);
	});

	it("keeps a small change in one bucket", () => {
		const result = budgeted(turboLanes.slice(0, 1));
		assert.equal(result.buckets.length, 1);
	});

	it("packs lanes that fit together into the same bucket", () => {
		const result = budgeted(
			Array.from({ length: 6 }, (_, i) =>
				lane(`s${i}`, { seconds: 150, turbo: true }),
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
