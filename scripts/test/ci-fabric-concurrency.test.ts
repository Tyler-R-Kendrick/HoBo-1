import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { asList, asObject, asText } from "../ci/attestation.mts";
import {
	coldBuildProjects,
	pricingPushRequired,
} from "../ci/pricing-check.mts";
import {
	distributionCost,
	independentPricingGroups,
	keepsSplit,
	packByMeasuredTime,
	partQueueSeconds,
	passedWorkspaceSuites,
	validateReceipt,
	validateWorker,
	validationGroups,
	validationPart,
	verifyAssignments,
	yieldsToMergeGroups,
} from "../ci/validation-pool.mts";
import { activeMergeGroups } from "../ci/workflow.mts";
import { workflowDocument } from "../lib/workflow-job-steps.mts";
import { withFields } from "./support/json-overlay.ts";

const workflow = workflowDocument(
	readFileSync(
		new URL("../../.github/workflows/hobo-ci.yml", import.meta.url),
		"utf8",
	),
);

describe("HoBo CI Fabric concurrency", () => {
	it("queues main pushes and cancels stale PR or merge-group runs for the same ref", () => {
		assert.deepEqual(asObject(workflow.concurrency), {
			group:
				"${{ github.workflow }}-${{ github.event_name }}-${{ github.ref }}",
			"cancel-in-progress":
				"${{ github.event_name == 'pull_request' || github.event_name == 'merge_group' }}",
		});
	});

	it("gives merge groups 40 minutes and keeps the separate PR validation budget", () => {
		const validate = asObject(asObject(workflow.jobs)?.validate);
		assert.equal(
			validate?.["timeout-minutes"],
			"${{ github.event_name == 'merge_group' && 40 || github.event_name == 'pull_request' && 90 || 40 }}",
		);
	});

	it("uses workflow-level concurrency for the validation and reporting jobs", () => {
		const jobs = asObject(workflow.jobs);
		assert.ok(jobs?.validate);
		assert.equal(
			asObject(asObject(jobs["relay-validate-parts"])?.with)?.cpus,
			4,
		);
		assert.equal(
			asObject(asObject(jobs["relay-validate"])?.with)?.cpus,
			undefined,
		);
		assert.equal(jobs["relay-validation-evidence"], undefined);
		assert.equal(jobs["validation-evidence"], undefined);
		const evidence = asObject(jobs["required-checks"]);
		assert.deepEqual(evidence?.needs, [
			"validate",
			"validate-direct",
			"validate-retry",
			"validate-parts",
			"stack-top",
		]);
		const condition = String(asObject(evidence?.env)?.HOBO_CI_EVIDENCE);
		for (const clause of [
			/needs\.validate\.outputs\.groups != ''/u,
			/needs\.validate\.outputs\.worker-evidence != 'true'/u,
			/needs\.validate-parts\.result == 'success'/u,
			/github\.event\.pull_request\.head\.repo\.full_name == github\.repository/u,
		])
			assert.match(condition, clause);
		const steps = asList(evidence?.steps)?.map(asObject) ?? [];
		const checkout = steps[0];
		assert.match(String(checkout?.uses), /^actions\/checkout@[0-9a-f]{40}$/u);
		assert.equal(asObject(checkout?.with)?.ref, undefined);
		assert.equal(steps[1]?.uses, "./.github/actions/ci-runner-preflight");
		const preflight = workflowDocument(
			readFileSync(
				new URL(
					"../../.github/actions/ci-runner-preflight/action.yml",
					import.meta.url,
				),
				"utf8",
			),
		);
		const probes = asList(asObject(preflight.runs)?.steps)?.map(asObject) ?? [];
		assert.ok(
			probes.length > 0 &&
				probes.every((step) => step?.uses === undefined && asText(step?.run)),
		);
		assert.ok(
			probes.some((step) =>
				asText(step?.run)?.includes("install-pinned-sjq.sh"),
			),
		);
		const paths = String(asObject(checkout?.with)?.["sparse-checkout"])
			.trim()
			.split("\n");
		for (const path of [
			".mise/locks",
			".github/actions",
			"scripts",
			"packages/internal/providers/ci/gh-actions",
		])
			assert.ok(paths.includes(path), path);
		assert.deepEqual(evidence?.permissions, {
			actions: "read",
			checks: "write",
			contents: "read",
		});
		assert.ok(jobs["required-checks"]);
		assert.ok(!jobs["pr-sidecar"]);
		for (const [id, job] of Object.entries(jobs)) {
			assert.equal(asObject(job)?.concurrency, undefined, id);
		}
	});
});

describe("Broad verification", () => {
	const shards = Array.from({ length: 8 }, (_, i) => `workspace-tests:${i}/8`);
	it("assigns whole shards and lanes exactly once and leaves short routes alone", () => {
		const ids = [
			...shards,
			"pr-affected",
			"pr-gate-validation",
			"pricing-gate:1/2",
			"pricing-gate:0/2",
			"data-live",
			"secret-scan",
		];
		const groups = validationGroups(ids);
		const four = Array.from({ length: 4 }, (_, i) => `workspace-tests:${i}/4`);
		assert.deepEqual(validationGroups(four), [
			[four[0], four[3]],
			[four[1], four[2]],
		]);
		assert.deepEqual(groups.flat().sort(), ids.sort());
		const combined = validationGroups([...ids, "cloudflare-workerd"]);
		assert.deepEqual(
			combined.find((group) => group.includes("cloudflare-workerd")),
			["cloudflare-workerd", "pricing-gate:0/2"],
		);
		assert.deepEqual(
			combined.find((group) => group.includes("pricing-gate:1/2")),
			["pricing-gate:1/2"],
		);
		assert.deepEqual(
			combined.flat().sort(),
			[...ids, "cloudflare-workerd"].sort(),
		);
		assert.deepEqual(
			validationGroups(["workspace-tests:0/1", "pr-affected"]),
			[],
		);
		const focused = [
			"workspace-tests:0/1",
			"pricing-gate:0/2",
			"pricing-gate:1/2",
			"data-live",
			"pr-affected",
		];
		assert.deepEqual(validationGroups(focused), [
			[focused[0]],
			[focused[2]],
			[focused[1]],
			[focused[3], focused[4]],
		]);
		assert.deepEqual(validationGroups(focused.slice(0, 3)), [
			[focused[0]],
			[focused[2]],
			[focused[1]],
		]);
		assert.deepEqual(validationGroups(focused.slice(0, 2)), []);
		assert.deepEqual(validationGroups(focused.slice(1, 3)), []);
		assert.deepEqual(
			validationGroups(focused.filter((id) => id !== "data-live")),
			[[focused[0], focused[4]], [focused[2]], [focused[1]]],
		);
		assert.throws(() => validationGroups([...ids, "pr-affected"]));
		assert.throws(() =>
			validationGroups([...shards.slice(0, 7), "workspace-tests:7/9"]),
		);
	});
	it("separates slow AWS work only when it repays dispatch and keeps every check", () => {
		const work = [
			"workspace-tests:0/1",
			"pr-affected",
			"pr-gate-validation",
			"pr-offpath",
			"release-integration:0/1",
		];
		assert.deepEqual(
			validationGroups([...work, "cloudflare-workerd", "cloudflare-container"]),
			[],
		);
		assert.deepEqual(
			validationGroups(["workspace-tests:0/1", "aws-emulator"]),
			[],
		);
		for (const extra of [
			[],
			[
				"data-live",
				"cloudflare-container",
				"cloudflare-workerd",
				"release-contract",
			],
		]) {
			const planned = [...work, "aws-emulator", ...extra];
			const groups = validationGroups(planned);
			assert.equal(groups.length, 3);
			assert.deepEqual(groups.flat().sort(), [...planned].sort());
			const cost = distributionCost(planned, groups);
			assert.ok(cost.distributed + 20 <= cost.local);
		}
	});
	it("charges for distribution before splitting the serial pricing and six-shard queue paths", () => {
		const pricing = ["pricing-gate:0/2", "pricing-gate:1/2"];
		const six = Array.from({ length: 6 }, (_, i) => `workspace-tests:${i}/6`);
		const checks = ["pr-gate-validation", "release-integration:0/1"];
		assert.deepEqual(validationGroups(pricing), []);
		assert.equal(validationGroups(six).length, 3);
		for (const planned of [
			[...pricing, "aws-emulator", "data-live", ...checks],
			[...six, ...checks],
		]) {
			const groups = validationGroups(planned);
			assert.equal(groups.length, 4);
			assert.deepEqual(groups.flat().sort(), [...planned].sort());
			const cost = distributionCost(planned, groups);
			assert.ok(cost.local - cost.distributed >= 20);
			groups.forEach((group, i) => {
				assert.ok(group.length);
				assert.deepEqual(
					validationPart(planned, {
						HOBO_CI_GROUPS: JSON.stringify(groups),
						HOBO_CI_PART: String(i),
					}),
					group,
				);
			});
		}
	});
	it("keeps a split only while the measured planner queue wait leaves it faster", () => {
		assert.equal(partQueueSeconds(0), 120);
		assert.equal(partQueueSeconds(90), 480);
		assert.equal(partQueueSeconds(600), 900);
		const six = Array.from({ length: 6 }, (_, i) => `workspace-tests:${i}/6`);
		const eight = Array.from({ length: 8 }, (_, i) => `workspace-tests:${i}/8`);
		const pricing = [
			"pricing-gate:0/2",
			"pricing-gate:1/2",
			"aws-emulator",
			"cloudflare-workerd",
			"cloudflare-container",
		];
		const tail = ["pr-affected", "data-live", "pr-gate-validation"];
		for (const planned of [
			[...six, ...tail],
			[...eight, ...tail],
			[...eight, ...pricing, ...tail],
		]) {
			const groups = validationGroups(planned);
			assert.ok(groups.length > 1);
			assert.equal(keepsSplit(planned, groups, false, undefined), true);
			assert.equal(keepsSplit(planned, groups, false, 0), true);
			assert.equal(keepsSplit(planned, groups, false, 600), false);
		}
		const sixGroups = validationGroups([...six, ...tail]);
		assert.equal(keepsSplit([...six, ...tail], sixGroups, false, 120), false);
		const pricingPlan = [...eight, ...pricing, ...tail];
		assert.equal(
			keepsSplit(pricingPlan, validationGroups(pricingPlan), false, 120),
			true,
		);
	});
	it("keeps pull-request validation on one runner while merge groups need runners", () => {
		assert.equal(yieldsToMergeGroups("pull_request", 1), true);
		assert.equal(yieldsToMergeGroups("pull_request", undefined), true);
		assert.equal(yieldsToMergeGroups("pull_request", 0), false);
		assert.equal(yieldsToMergeGroups("merge_group", 3), false);
		assert.equal(yieldsToMergeGroups("merge_group", undefined), false);
		const source = readFileSync(
			new URL("../ci/workflow.mts", import.meta.url),
			"utf8",
		);
		assert.match(
			source,
			/!yields && keepsSplit\(selected\.planned, planned, workerEvidence, queued\)/,
		);
	});
	it("counts queued and running merge groups and reports an unreadable queue as unknown", async () => {
		const saved = { ...process.env };
		const realFetch = globalThis.fetch;
		const requested: string[] = [];
		const answer = (
			counts: { queued?: number; in_progress?: number },
			ok = true,
		) => {
			globalThis.fetch = (async (url: string | URL) => {
				requested.push(String(url));
				const status = new URL(String(url)).searchParams.get("status");
				const count = status === "queued" ? counts.queued : counts.in_progress;
				return new Response(JSON.stringify({ total_count: count }), {
					status: ok ? 200 : 403,
				});
			}) as typeof fetch;
		};
		try {
			Object.assign(process.env, {
				GH_TOKEN: "token",
				GITHUB_API_URL: "https://api.example",
				GITHUB_REPOSITORY: "owner/repo",
			});
			answer({ queued: 2, in_progress: 3 });
			assert.equal(await activeMergeGroups(), 5);
			assert.deepEqual(requested.sort(), [
				"https://api.example/repos/owner/repo/actions/runs?event=merge_group&status=in_progress&per_page=1",
				"https://api.example/repos/owner/repo/actions/runs?event=merge_group&status=queued&per_page=1",
			]);
			answer({ queued: 0, in_progress: 0 });
			assert.equal(await activeMergeGroups(), 0);
			answer({ queued: 0 });
			assert.equal(await activeMergeGroups(), undefined);
			answer({ queued: 0, in_progress: 0 }, false);
			assert.equal(await activeMergeGroups(), undefined);
			globalThis.fetch = (async () => {
				throw new Error("offline");
			}) as typeof fetch;
			assert.equal(await activeMergeGroups(), undefined);
			process.env.GITHUB_REPOSITORY = "";
			assert.equal(await activeMergeGroups(), undefined);
		} finally {
			globalThis.fetch = realFetch;
			process.env = saved;
		}
	});
	it("separates pricing from emulators on four shards without adding a worker", () => {
		const four = Array.from({ length: 4 }, (_, i) => `workspace-tests:${i}/4`);
		const emulators = [
			"aws-emulator",
			"cloudflare-workerd",
			"cloudflare-container",
		];
		const shared = [
			...four,
			"pricing-gate:1/2",
			"pricing-gate:0/2",
			...emulators,
			"pr-gate-validation",
		];
		const groups = validationGroups([...shared, "pr-affected"]);
		assert.deepEqual(groups.slice(2), [
			["pricing-gate:1/2"],
			["pr-affected", ...emulators],
			["pricing-gate:0/2"],
			["pr-gate-validation"],
		]);
		assert.deepEqual(validationGroups(shared).slice(2), [
			["pricing-gate:1/2"],
			emulators,
			["pricing-gate:0/2"],
			["pr-gate-validation"],
		]);
	});
	it("keeps AWS off pricing without adding another worker to broad affected plans", () => {
		const planned = [
			...shards,
			"pr-affected",
			"aws-emulator",
			"cloudflare-container",
			"pricing-gate:0/2",
			"pricing-gate:1/2",
			"pr-gate-validation",
			"data-live",
			"pr-offpath",
			"release-integration:0/1",
		];
		const groups = validationGroups(planned);
		assert.equal(groups.length, 8);
		assert.deepEqual(groups.flat().sort(), [...planned].sort());
		assert.deepEqual(
			groups.find((group) => group.includes("aws-emulator")),
			["pr-affected", "aws-emulator"],
		);
		assert.deepEqual(
			groups.find((group) => group.includes("pricing-gate:0/2")),
			[
				"cloudflare-container",
				"pricing-gate:0/2",
				"pr-offpath",
				"release-integration:0/1",
			],
		);
	});
	it("shares short builds when live databases and impact validation compete for the same worker", () => {
		const builds = ["pr-offpath", "release-integration:0/1"];
		const pricing = ["cloudflare-workerd", "pricing-gate:0/2"];
		const lanes = [
			...shards,
			"pricing-gate:1/2",
			"pr-affected",
			...pricing,
			...builds,
			"pr-gate-validation",
			"data-live",
		];
		const groups = validationGroups(lanes);
		assert.deepEqual(groups.flat().sort(), [...lanes].sort());
		assert.equal(groups.length, 8);
		assert.deepEqual(groups.at(-2), [...pricing, ...builds]);
		assert.deepEqual(groups.at(-1), ["pr-gate-validation", "data-live"]);
		for (const absent of [
			"data-live",
			"pr-gate-validation",
			"pricing-gate:1/2",
			"cloudflare-workerd",
		]) {
			const reduced = validationGroups(lanes.filter((id) => id !== absent));
			for (const build of builds) assert.ok(reduced.at(-1)?.includes(build));
		}
	});
	it("packs the affected and live-database groups by measured lane time", () => {
		const six = Array.from({ length: 6 }, (_, i) => `workspace-tests:${i}/6`);
		const residual = [
			"secret-scan",
			"actions-lock",
			"data-live",
			"pr-gate-validation",
			"pr-offpath",
			"release-integration:0/1",
		];
		for (const workspace of [six, shards]) {
			const planned = [...workspace, "pr-affected", ...residual];
			const groups = validationGroups(planned);
			assert.deepEqual(groups.flat().sort(), [...planned].sort());
			assert.deepEqual(groups.slice(-2), [
				[
					"pr-affected",
					"pr-gate-validation",
					"release-integration:0/1",
					"pr-offpath",
					"actions-lock",
					"secret-scan",
				],
				["data-live"],
			]);
			for (const [i, group] of groups.entries())
				assert.deepEqual(
					validationPart(planned, {
						HOBO_CI_GROUPS: JSON.stringify(groups),
						HOBO_CI_PART: String(i),
					}),
					group,
				);
		}
		const unmeasured = [
			...six,
			"pr-affected",
			...residual,
			"scripts-tests:0/1",
		];
		assert.deepEqual(validationGroups(unmeasured).slice(-2), [
			["pr-affected"],
			[...residual, "scripts-tests:0/1"],
		]);
		assert.deepEqual(packByMeasuredTime(["pr-affected", "data-live"]), [
			["data-live"],
			["pr-affected"],
		]);
	});
	it("uses the same verified partition for install and execution, including group zero", () => {
		const planned = [...shards, "pr-affected"];
		const groups = validationGroups(planned);
		const env = { HOBO_CI_GROUPS: JSON.stringify(groups), HOBO_CI_PART: "0" };
		assert.deepEqual(validationPart(planned, env), groups[0]);
		assert.equal(validationPart(planned, {}), undefined);
		for (const part of ["", "00", "-1", "99"])
			assert.throws(() =>
				validationPart(planned, { ...env, HOBO_CI_PART: part }),
			);
		assert.throws(() => validationPart(shards, env));
	});

	it("keeps the collector unless both pricing shards and the gate are independent", () => {
		const gate = [
			"actions-lock",
			"pr-affected",
			"pr-gate-validation",
			"secret-scan",
		];
		const parts = [["pricing-gate:1/2"], ["pricing-gate:0/2"]];
		const groups = validationGroups([...parts.flat(), ...gate]);
		assert.ok(independentPricingGroups(groups));
		for (const indexes of ["", "[0,1]", "[0,1,1]", "[1,2]"]) {
			assert.throws(() =>
				validationPart(groups.flat(), {
					HOBO_CI_GROUPS: JSON.stringify(groups),
					HOBO_CI_PART: "1",
					HOBO_CI_INDEXES: indexes,
					HOBO_CI_WORKER_EVIDENCE: "true",
				}),
			);
		}
		for (const extra of [
			"unknown",
			"workspace-tests:0/1",
			"pr-affected",
			"release-integration:0/1",
		]) {
			assert.equal(
				independentPricingGroups([...parts, [...gate, extra]]),
				false,
			);
		}
		assert.equal(independentPricingGroups([...parts, ["secret-scan"]]), false);
		assert.equal(
			independentPricingGroups([...parts, gate, ["data-live"]]),
			false,
		);
		assert.equal(
			independentPricingGroups([
				["pricing-gate:0/2"],
				["pricing-gate:0/2"],
				gate,
			]),
			false,
		);
	});
	it("rejects missing, duplicate, failed and unrelated evidence", () => {
		const [a, b] = [
			{ id: "a", status: "passed" },
			{ id: "b", status: "passed" },
		] as const;
		for (const bad of [
			[a],
			[a, a],
			[a, { ...b, status: "failed" }],
			[a, { ...b, id: "c" }],
		])
			assert.throws(() => validateReceipt(["a", "b"], bad));
		assert.deepEqual(validateReceipt(["a", "b"], [b, a]), [b, a]);
		for (const id of ["workspace-tests:0/8", "pricing-gate:1/2"])
			assert.throws(() =>
				validateReceipt([id], [{ id, status: "not-needed" }]),
			);
		verifyAssignments(["@hobo/a"], ["@hobo/a", "@hobo/b"]);
		assert.throws(() => verifyAssignments(["@hobo/a"], ["@hobo/b"]));
	});
	it("counts workspace suites from mixed groups only when workspace lanes passed", () => {
		const mixed = ["workspace-tests:0/1", "pr-affected"];
		const suites = ["@hobo/a"];
		for (const other of ["passed", "not-needed"]) {
			const passed = passedWorkspaceSuites(
				mixed,
				[
					{ id: "workspace-tests:0/1", status: "passed" },
					{ id: "pr-affected", status: other },
				],
				suites,
			);
			assert.deepEqual(passed, suites);
			verifyAssignments(suites, passed);
		}
		assert.deepEqual(
			passedWorkspaceSuites(
				["pr-affected", "workspace-tests:0/1"],
				[
					{ id: "pr-affected", status: "passed" },
					{ id: "workspace-tests:0/1", status: "passed" },
				],
				suites,
			),
			suites,
		);
		const failed = passedWorkspaceSuites(
			mixed,
			[
				{ id: "workspace-tests:0/1", status: "failed" },
				{ id: "pr-affected", status: "passed" },
			],
			suites,
		);
		assert.deepEqual(failed, []);
		assert.throws(
			() => verifyAssignments(suites, failed),
			/Missing completed workspace suite/u,
		);
		assert.deepEqual(
			passedWorkspaceSuites(
				mixed,
				[{ id: "pr-affected", status: "passed" }],
				suites,
			),
			[],
		);
		assert.throws(
			() =>
				verifyAssignments(
					suites,
					passedWorkspaceSuites(
						mixed,
						[
							{ id: "workspace-tests:0/1", status: "passed" },
							{ id: "pr-affected", status: "passed" },
						],
						["@hobo/b"],
					),
				),
			/Missing completed workspace suite/u,
		);
		assert.deepEqual(
			passedWorkspaceSuites(
				["pr-affected"],
				[{ id: "pr-affected", status: "passed" }],
				suites,
			),
			[],
		);
	});
	it("rejects malformed suite names and mismatched status codes before giving credit", () => {
		const workspace = {
			id: "workspace-tests:0/1",
			status: "passed",
			code: 0,
		} as const;
		const affected = { id: "pr-affected", status: "passed", code: 0 } as const;
		const offpath = {
			id: "pr-offpath",
			status: "not-needed",
			code: 78,
		} as const;
		const suites = ["@hobo/site"];
		const mixed = [workspace.id, affected.id, offpath.id];
		const results = [offpath, workspace, affected];
		const evidence = validateWorker(mixed, results, suites, suites);
		verifyAssignments(evidence.claimed, evidence.passed);
		assert.deepEqual(evidence.results, results);
		for (const worker of [
			validateWorker([affected.id], [affected], suites, suites),
			validateWorker(mixed, results, [], suites),
		])
			assert.throws(() => verifyAssignments(worker.claimed, worker.passed));
		for (const bad of [
			{ ...workspace, code: 1 },
			{ ...workspace, status: "not-needed", code: 78 },
			{ ...workspace, status: "failed", code: 1 },
		] as const)
			assert.throws(() =>
				validateWorker(mixed, [bad, affected, offpath], suites, suites),
			);
		for (const bad of ["@hobo/site", [1], ["@hobo/site/partial"]]) {
			assert.throws(() => validateWorker(mixed, results, bad, suites));
			assert.throws(() => validateWorker(mixed, results, suites, bad));
		}
	});
	it("retains Turbo when a build is cached or there is a non-build edge", () => {
		const build = {
			task: "build",
			taskId: "@hobo/a#build",
			dependencies: [],
			cache: { status: "MISS" },
		};
		const test = {
			...build,
			task: "test",
			taskId: "@hobo/a#test",
			dependencies: [build.taskId],
		};
		assert.deepEqual(coldBuildProjects([build, test]), ["@hobo/a"]);
		assert.deepEqual(
			coldBuildProjects([{ ...build, cache: { status: "HIT" } }, test]),
			[],
		);
		assert.deepEqual(
			coldBuildProjects([build, { ...test, dependencies: ["b#check"] }]),
			[],
		);
	});
});

it("skips disconnected pricing work only for proven main changes", () => {
	const before = (path: string) => readFileSync(path, "utf8");
	const config = "packages/internal/providers/cloud/aws-yard/vitest.config.ts";
	assert.equal(pricingPushRequired([config], before), false);
	assert.equal(pricingPushRequired([config, "vitest.config.ts"], before), true);
	const cli = "apps/cli/package.json";
	assert.equal(
		pricingPushRequired([cli], (path) =>
			JSON.stringify(
				withFields(JSON.parse(before(path)), { description: "old" }),
			),
		),
		false,
	);
	assert.equal(
		pricingPushRequired(
			["packages/internal/core/commands/src/agent-docs/generate.ts"],
			before,
		),
		false,
	);
	for (const changed of [
		null,
		[],
		[cli, "packages/internal/core/kernel/src/index.ts"],
		[cli, "pnpm-lock.yaml"],
		["packages/internal/economics/pricing/package.json"],
		["packages/missing/package.json"],
		["pnpm-workspace.yaml"],
	])
		assert.equal(pricingPushRequired(changed, before), true);
	assert.equal(
		pricingPushRequired([cli], (path) =>
			JSON.stringify(
				withFields(JSON.parse(before(path)), { dependencies: {} }),
			),
		),
		true,
	);
	assert.equal(
		pricingPushRequired([cli], () => "broken"),
		true,
	);
});
