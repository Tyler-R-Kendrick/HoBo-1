import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { computeJobMemoryConfig } from "../../../../packages/internal/providers/ci/gh-actions/src/isolated-worker/job-memory-config.ts";
import { independentPricingGroups, validationGroups, validationPart, validateReceipt } from "../../../../scripts/ci/validation-pool.mts";
import { provenTreeBase } from "../../../../scripts/ci/proven-tree.mts";
import { laneEnv, loadLanes } from "../../../../scripts/ci/ci-lanes.mts";
import { checkpointName, completeLaneCounts, verifiedCheckpointLanes } from "../../../../scripts/ci/lane-checkpoints.mts";
import {
	DEVELOPMENT_CEREMONY_TEST_FILES,
	RELEASE_CANDIDATE_TEST_FILES,
	RELEASE_INTEGRATION_TEST_FILES,
} from "../../../../apps/cli/test/support/release-integration-test-files.ts";

const observedWorkersAtFourCpus = [[3916, 1], [15701, 4]] as const;
for (const [limitMb, expected] of observedWorkersAtFourCpus) {
	const config = computeJobMemoryConfig({ limitMb, cpuCount: 4 });
	assert.equal(config.vitestMaxWorkers, expected);
}
for (const count of [0, 1, 2, 3, 4, 6, 8]) {
	const workspace = Array.from({ length: count }, (_, i) => `workspace-tests:${i}/${count}`);
	for (const live of [[], ["data-live"]]) {
		const pricing = ["pricing-gate:0/2", "pricing-gate:1/2"];
		const planned = [...workspace, ...pricing, ...live, "pr-gate-validation"];
		const groups = validationGroups(planned);
		assert.equal(independentPricingGroups(groups), count === 0);
		for (const [i, group] of groups.entries()) {
			const reconstruct = () => validationPart(planned, {
				HOBO_CI_GROUPS: JSON.stringify(groups),
				HOBO_CI_INDEXES: JSON.stringify([...groups.keys()]),
				HOBO_CI_PART: String(i),
				HOBO_CI_WORKER_EVIDENCE: "true",
			});
			if (count === 0) assert.deepEqual(reconstruct(), group);
			else assert.throws(reconstruct);
		}
		assert.deepEqual(groups.flat().sort(), [...planned].sort());
		for (const id of pricing) assert.deepEqual(groups.find((g) => g.includes(id)), [id]);
		for (const group of groups) {
			const results = group.map((id) => ({ id, status: "passed" }));
			assert.deepEqual(validateReceipt(group, results), results);
			for (const omitted of group) {
				assert.throws(() => validateReceipt(group, results.filter(({ id }) => id !== omitted)));
			}
		}
	}
}

const integrationFiles = [
	...RELEASE_CANDIDATE_TEST_FILES,
	...DEVELOPMENT_CEREMONY_TEST_FILES,
];
assert.equal(new Set(integrationFiles).size, integrationFiles.length);
assert.deepEqual([...RELEASE_INTEGRATION_TEST_FILES].sort(), integrationFiles.sort());
const releaseLane = loadLanes("scripts/ci/lanes").find(({ id }) => id === "release-integration");
assert.ok(releaseLane);
assert.ok(releaseLane.events.includes("pull_request"));
assert.ok(releaseLane.events.includes("merge_group"));
assert.equal(releaseLane.shards, 1);

assert.deepEqual(loadLanes("scripts/ci/lanes").find(({ id }) => id === "state-machine-verification")?.events, ["workflow_dispatch"]);
assert.deepEqual(loadLanes("scripts/ci/lanes").find(({ id }) => id === "scripts-tests")?.events, ["workflow_dispatch"]);

const paths = ["workspace-input", "script-input", "release-integration-input"];
const subsets = Array.from({ length: 2 ** paths.length }, (_, bits) =>
	paths.filter((_, index) => (bits & (1 << index)) !== 0),
);
const base = "1".repeat(40);
const proven = "2".repeat(40);
const tree = "3".repeat(40);

const planned = ["pr-gate-validation", "actions-lock", "scripts-tests:0/1", "workspace-tests:0/2", "workspace-tests:1/2", "release-integration:0/1"];
const runtime = { RUNNER_ENVIRONMENT: "github-hosted", ImageOS: "ubuntu24", ImageVersion: "version" };
const recordGit = (args: readonly string[]) => args[0] === "rev-parse" && args[1] === `${proven}^{tree}` ? tree : undefined;
const workspace = ["workspace-tests:0/2", "workspace-tests:1/2"];
for (const first of ["passed", "failed", "skipped", "cancelled", "missing", "duplicate"]) {
	for (const second of ["passed", "failed", "skipped", "cancelled", "missing", "duplicate"]) {
		const results = [first, second].flatMap((status, index) => {
			const id = workspace[index];
			if (!id || status === "missing") return [];
			if (status === "duplicate") return [{ id, status: "passed" }, { id, status: "passed" }];
			return [{ id, status }];
		});
		assert.deepEqual(completeLaneCounts(workspace, results), [0, first === "passed" && second === "passed" ? 2 : 0, 0, 0]);
	}
}
for (let completed = 0; completed < 2 ** planned.length; completed++) {
	const passed = planned.filter((_, index) => (completed & (1 << index)) !== 0);
	const results = planned.map((id) => ({ id, status: passed.includes(id) ? "passed" : "not-needed" }));
	const name = checkpointName({ commit: proven, base, planned, results, env: runtime, git: recordGit });
	for (const sameTree of [false, true]) {
		for (const sameImage of [false, true]) {
			for (const sameBase of [false, true]) {
				for (const policy of ["missing", "active", "provider", "shared-provider", "unchanged"]) {
					const policyMatches = policy === "provider" || policy === "unchanged";
					for (const workspaceCovered of [false, true]) {
						const git = (args: readonly string[]) => {
							if (args[0] === "rev-parse") {
								if (args[1] === "HEAD^{tree}" && !sameTree) return "4".repeat(40);
								return tree;
							}
							if (args[0] === "merge-base" && args[1] !== "--is-ancestor") return base;
							if (args[0] === "grep") {
								const provider = `${base}:.github/workflows/aws-emulator.yml`;
								return policy === "shared-provider" ? `${provider}\n${base}:.github/workflows/hobo-ci.yml` : provider;
							}
							if (args[0] === "diff" && args[1] === "--raw") {
								if (policy === "missing") return undefined;
								if (policy === "unchanged") return "";
								const path = policy === "active" ? "scripts/ci/ci-lanes.mts" : ".github/actions/provider-cache/action.yml";
								return `:100644 100644 ${base} ${proven} M\0${path}\0`;
							}
							return "";
						};
						const covered = verifiedCheckpointLanes({ name, proven, tree, base: sameBase ? base : "4".repeat(40), planned, env: { ...runtime, ImageVersion: sameImage ? "version" : "different" }, git, workspaceCovered: () => workspaceCovered });
						const eligible = sameTree && sameImage && sameBase && policyMatches;
						assert.deepEqual(covered, eligible ? planned.filter((id) => {
							if (id.startsWith("workspace-tests:")) return workspaceCovered && passed.includes("workspace-tests:0/2") && passed.includes("workspace-tests:1/2");
							return (id.startsWith("scripts-tests:") || id.startsWith("release-integration:")) && passed.includes(id);
						}) : []);
					}
				}
			}
		}
	}
}

for (const groupDelta of subsets) {
	for (const prDelta of subsets) {
		for (const evidence of [false, true]) {
			const git = (args: readonly string[]) => {
				switch (args[0]) {
					case "cat-file":
						return "";
					case "rev-parse":
						return evidence ? tree : "4".repeat(40);
					case "merge-base":
						return "";
					case "diff":
						return (args.includes(base) ? groupDelta : prDelta).join("\0");
					default:
						throw new Error(`unexpected git command: ${args.join(" ")}`);
				}
			};
			const actual = provenTreeBase({
				base,
				proven,
				tree,
				git,
				verifyOnly: true,
			});
			const reusable =
				evidence && prDelta.every((path) => groupDelta.includes(path));
			assert.equal(actual.base, reusable ? proven : "");
		}
	}
}

for (const lane of loadLanes("scripts/ci/lanes")) {
	for (const event of ["pull_request", "merge_group"]) {
		const from = laneEnv(
			{ EVENT_NAME: event, CI_BASE: base, CI_VERIFIED_PR_BASE: proven },
			lane,
		).CI_BASE;
		const shared = [
			"scripts-tests",
			"workspace-tests",
		].includes(lane.id);
		assert.equal(
			from,
			event === "merge_group" && shared ? proven : base,
			lane.id,
		);
	}
}

const list = (...args: string[]) =>
	execFileSync(
		"bash",
		["scripts/checks/all-state-machines.sh", "--list", ...args],
		{
			encoding: "utf8",
		},
	)
		.trim()
		.split("\n")
		.filter(Boolean);
const focused = [
	"verify-ci-pool-routing",
	"verify-dev-bootstrap",
	"verify-yard-funded-admission",
];
for (const selection of [[], focused]) {
	for (const shardCount of [1, 2, 3]) {
		const shards = Array.from({ length: shardCount }, (_, shard) =>
			list(`--shard=${shard}/${shardCount}`, ...selection),
		);
		assert.deepEqual(shards.flat().sort(), list(...selection).sort());
	}
}
const fixture = mkdtempSync(join(tmpdir(), "hobo-planned-skills-"));
try {
	writeFileSync(join(fixture, "python3"), "#!/usr/bin/env sh\nexit 0\n", {
		mode: 0o755,
	});
	writeFileSync(
		join(fixture, "z3"),
		"#!/usr/bin/env sh\nprintf '%s\\n' 'Z3 version 4.15.4'\n",
		{ mode: 0o755 },
	);
	writeFileSync(
		join(fixture, "mise"),
		'#!/usr/bin/env sh\nprintf \'%s\\n\' "${0%/*}/z3"\n',
		{ mode: 0o755 },
	);
	writeFileSync(
		join(fixture, "node"),
		"#!/usr/bin/env sh\nprintf '%s\\n' /fixture/tla2tools.jar\n",
		{ mode: 0o755 },
	);
	writeFileSync(
		join(fixture, "pnpm"),
		'#!/usr/bin/env sh\nif [ "$2" = verify:state-machines ]; then\n  test -z "$TLA2TOOLS" && test "$HOBO_Z3" = "${0%/*}/z3" || exit 1\n  printf \'%s\\n\' "$@"\nfi\n',
		{ mode: 0o755 },
	);
	const plan = join(fixture, "skills");
	writeFileSync(plan, `${focused.join(" ")}\n`);
	const output = execFileSync(
		"bash",
		["scripts/ci/lanes/state-machine-verification.sh"],
		{
			encoding: "utf8",
			env: {
				...process.env,
				CI_BASE: "",
				EVENT_NAME: "workflow_dispatch",
				LANE_SHARD: "0",
				LANE_SHARDS: "3",
				HOBO_MODEL_CHECKER: "default",
				TLA2TOOLS: "",
				PATH: `${fixture}${delimiter}${process.env.PATH ?? ""}`,
				STATE_MACHINE_PLAN: plan,
			},
		},
	);
	assert.deepEqual(output.trim().split("\n").slice(-focused.length), focused);
} finally {
	rmSync(fixture, { recursive: true, force: true });
}
console.log(
	"PR delta model cases, lane eligibility, and real shard partitions agree.",
);
