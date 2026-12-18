import assert from "node:assert/strict";
import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	type JsonValue,
	main,
	type RouteDecision,
} from "../ci/route-runner.mts";
import { readRunnerRouting } from "../ci/runner-routing.mts";
import { withFields } from "./support/json-overlay.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const rawConfig = readFileSync(join(root, ".hobo/ci.json"), "utf8");
const config = JSON.parse(rawConfig);
const committedRouting = readRunnerRouting(rawConfig);
if (!committedRouting)
	throw new Error("the committed .hobo/ci.json has no readable runnerRouting");
const { maxWaitSeconds } = committedRouting.queue;
const routing = (pin: string) =>
	JSON.stringify(
		withFields(config, {
			runnerRouting: { ...config.runnerRouting, pin },
		}),
	);
const routingWithTrunkLend = (trunkLend: 0 | 1) =>
	JSON.stringify(
		withFields(config, {
			runnerRouting: {
				...config.runnerRouting,
				pin: "auto",
				box: { ...config.runnerRouting.box, trunkLend },
			},
		}),
	);
const env = {
	GITHUB_WORKSPACE: root,
	GITHUB_EVENT_NAME: "pull_request",
	GITHUB_WORKFLOW_REF:
		"Hobo-Labs/HoBo/.github/workflows/hobo-ci.yml@refs/pull/1/merge",
	GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
	GITHUB_REPOSITORY_ID: "1274791462",
	GITHUB_REPOSITORY_OWNER_ID: "344805935",
	GITHUB_RUN_ID: "73",
	GITHUB_RUN_ATTEMPT: "2",
	GITHUB_SHA: "a".repeat(40),
	GITHUB_TOKEN: "token",
};
const publicRepo = {
	id: 1274791462,
	owner: { id: 344805935 },
	private: false,
	visibility: "public",
	disabled: false,
	archived: false,
};
const readPublic: typeof fetch = async (url) => {
	const path = String(url);
	if (path === "https://api.github.com/repos/Hobo-Labs/HoBo")
		return Response.json(publicRepo);
	if (path.includes("/actions/runs"))
		return Response.json({ workflow_runs: [] });
	throw new Error(`unexpected read ${path}`);
};
const hostedQueueFetch = (
	jobs: readonly JsonValue[],
	asked: string[] = [],
): typeof fetch => {
	return async (url) => {
		const path = String(url);
		asked.push(path);
		if (path === "https://api.github.com/repos/Hobo-Labs/HoBo")
			return Response.json(publicRepo);
		if (path.includes("/actions/runs/") && path.includes("/jobs"))
			return Response.json({ jobs });
		if (path.includes("/actions/runs"))
			return Response.json({
				workflow_runs: [
					{
						id: 40,
						path: ".github/workflows/hobo-ci.yml",
						status: "in_progress",
						created_at: new Date().toISOString(),
						updated_at: new Date().toISOString(),
					},
				],
			});
		throw new Error(`unexpected read ${path}`);
	};
};
const saturatedHostedJobs: JsonValue[] = [10, 20, 30].map((wait) => ({
	run_id: 40,
	status: "queued",
	labels: ["ubuntu-24.04"],
	created_at: new Date(Date.now() - wait * 1000).toISOString(),
}));
const agent37Job = (waitSeconds: number): JsonValue => ({
	run_id: 40,
	status: "queued",
	labels: ["hobo-agent37"],
	created_at: new Date(Date.now() - waitSeconds * 1000).toISOString(),
});
const runningAgent37 = (): JsonValue => ({
	run_id: 40,
	status: "in_progress",
	labels: ["hobo-agent37"],
	runner_name: "hobo-a37-1",
	created_at: new Date(Date.now() - 35_000).toISOString(),
	started_at: new Date(Date.now() - 30_000).toISOString(),
});
const refusingAgent37 = agent37Job(maxWaitSeconds + 30);
const refusingArc: JsonValue = {
	run_id: 40,
	status: "queued",
	labels: ["hobo-arc"],
	created_at: new Date(Date.now() - (maxWaitSeconds + 30) * 1000).toISOString(),
};
const refusingOnDemand = [refusingAgent37, refusingArc];
const abandonedAgent37: JsonValue = {
	run_id: 41,
	status: "completed",
	conclusion: "cancelled",
	labels: ["hobo-agent37"],
	runner_name: null,
	created_at: new Date(
		Date.now() - (maxWaitSeconds + 600) * 1000,
	).toISOString(),
	completed_at: new Date(Date.now() - 60_000).toISOString(),
};
const fleetRunnerQueueFetch = (
	runners: JsonValue,
	jobs: readonly JsonValue[] = saturatedHostedJobs,
): typeof fetch => {
	return async (url) => {
		const path = String(url);
		if (path === "https://api.github.com/repos/Hobo-Labs/HoBo")
			return Response.json(publicRepo);
		if (path.includes("/actions/runners")) return Response.json(runners);
		if (path.includes("/actions/variables/"))
			return Response.json({ message: "Not Found" });
		if (path.includes("/actions/runs/") && path.includes("/jobs"))
			return Response.json({ jobs });
		if (path.includes("/actions/runs"))
			return Response.json({
				workflow_runs: [
					{
						id: 40,
						path: ".github/workflows/hobo-ci.yml",
						status: "in_progress",
						created_at: new Date().toISOString(),
						updated_at: new Date().toISOString(),
					},
				],
			});
		throw new Error(`unexpected read ${path}`);
	};
};
const healthyPickup = (label: string, index = 1): JsonValue => ({
	run_id: 40,
	status: "completed",
	conclusion: "success",
	labels: [label],
	runner_name: `${label}-runner-${index}`,
	created_at: new Date(Date.now() - 180_000).toISOString(),
	started_at: new Date(Date.now() - 175_000).toISOString(),
	completed_at: new Date(Date.now() - 60_000).toISOString(),
});
const healthyPickups = (label: string): JsonValue[] => [
	healthyPickup(label, 1),
	healthyPickup(label, 2),
];
const runnerPage = (
	label: string,
	online: number,
	busy: number,
): JsonValue => ({
	runners: Array.from({ length: online }, (_, index) => ({
		name: `${label}-${index + 1}`,
		status: "online",
		busy: index < busy,
		labels: [{ name: label }],
	})),
});
const sameRepositoryPayload: JsonValue = {
	pull_request: {
		base: { repo: { full_name: "Hobo-Labs/HoBo" } },
		head: { repo: { full_name: "Hobo-Labs/HoBo" } },
	},
};
const forkPayload: JsonValue = {
	pull_request: {
		base: { repo: { full_name: "Hobo-Labs/HoBo" } },
		head: { repo: { full_name: "someone/HoBo" } },
	},
};

describe("PR batch routing", () => {
	it("keeps merge-group release batches off an unreserved fleet", async () => {
		const merge = {
			...env,
			GITHUB_EVENT_NAME: "merge_group",
			GITHUB_WORKFLOW_REF:
				"Hobo-Labs/HoBo/.github/workflows/release-hobo.yml@refs/heads/main",
		};
		for (const [args, reason] of [
			[[], /no healthy fleet capacity/u],
			[
				["--include-own-run", "true"],
				/merge-group batch.*no verified fleet capacity/u,
			],
		] as const) {
			const decision = await main(args, merge, {
				routingConfig: routing("auto"),
				fetch: async (url, init) =>
					String(url).includes("/actions/runners")
						? Response.json({ total_count: 0, runners: [] })
						: readPublic(url, init),
			});
			assert.deepEqual(
				[decision.tier, decision.runner],
				["github", "ubuntu-24.04"],
			);
			assert.match(decision.reason, reason);
		}
	});

	it("routes a merge-group release batch to an idle hobo runner before GitHub-hosted", async () => {
		const decision = await main(
			[],
			{
				...env,
				GITHUB_EVENT_NAME: "merge_group",
				GITHUB_WORKFLOW_REF:
					"Hobo-Labs/HoBo/.github/workflows/release-hobo.yml@refs/heads/main",
			},
			{
				routingConfig: routing("auto"),
				eventPayload: {},
				fetch: fleetRunnerQueueFetch(runnerPage("hobo", 3, 1), [
					...saturatedHostedJobs,
					...healthyPickups("hobo"),
				]),
			},
		);
		assert.deepEqual(
			[decision.tier, decision.runner, decision.refusedBy],
			["fleet", "hobo", "none"],
		);
		assert.match(decision.reason, /capacity chose hobo/u);
	});

	it("routes a merge-group release batch to an idle prepaid-wallet pool when hobo is busy", async () => {
		const decision = await main(
			[],
			{
				...env,
				GITHUB_EVENT_NAME: "merge_group",
				GITHUB_WORKFLOW_REF:
					"Hobo-Labs/HoBo/.github/workflows/release-hobo.yml@refs/heads/main",
			},
			{
				routingConfig: routing("auto"),
				verifyPrBatchCapacity: async () => true,
				eventPayload: {},
				fetch: fleetRunnerQueueFetch(
					{
						runners: [
							...(runnerPage("hobo", 2, 2) as { runners: JsonValue[] }).runners,
							...(runnerPage("hobo-agent37", 2, 0) as { runners: JsonValue[] })
								.runners,
						],
					},
					[...saturatedHostedJobs, ...healthyPickups("hobo-agent37")],
				),
			},
		);
		assert.deepEqual(
			[decision.tier, decision.runner],
			["agent37", "hobo-agent37"],
		);
		assert.match(decision.reason, /prepaid capacity/u);
	});

	it("refuses the merge-group release fallback when public compute cannot be verified", async () => {
		const merge = {
			...env,
			GITHUB_EVENT_NAME: "merge_group",
			GITHUB_WORKFLOW_REF:
				"Hobo-Labs/HoBo/.github/workflows/release-hobo.yml@refs/heads/main",
		};
		await assert.rejects(
			main([], merge, {
				routingConfig: routing("auto"),
				fetch: async (url) =>
					String(url).includes("/actions/runners")
						? Response.json({ total_count: 0, runners: [] })
						: Response.json({
								...publicRepo,
								private: true,
								visibility: "private",
							}),
			}),
			/merge-group.*public compute evidence is unavailable/u,
		);
	});

	it("requires a Broker claim for an explicit merge-group release fleet pin", async () => {
		const merge = { ...env, GITHUB_EVENT_NAME: "merge_group" };
		const release = {
			...merge,
			GITHUB_WORKFLOW_REF:
				"Hobo-Labs/HoBo/.github/workflows/release-hobo.yml@refs/heads/gh-readonly-queue/main/pr-1",
		};
		const fetchUnexpected = async () => {
			throw new Error("unexpected read");
		};
		await assert.rejects(
			main([], release, {
				routingConfig: routing("fleet"),
				fetch: fetchUnexpected,
			}),
			/requires a verified capacity and Broker claim/u,
		);
		const fabric = await main([], merge, {
			routingConfig: routing("fleet"),
			fetch: fetchUnexpected,
		});
		assert.deepEqual([fabric.tier, fabric.runner], ["fleet", "hobo-trunk"]);
		const decision = await main([], release, {
			routingConfig: routing("fleet"),
			fetch: fetchUnexpected,
			verifyPrBatchCapacity: async (scope) => {
				assert.equal(scope.runner, "hobo-trunk");
				return true;
			},
		});
		assert.deepEqual([decision.tier, decision.runner], ["fleet", "hobo-trunk"]);
	});

	it("does not send an optional box into an unreserved merge-group release batch", async () => {
		const dir = mkdtempSync(join(tmpdir(), "merge-batch-route-"));
		try {
			const output = join(dir, "output");
			writeFileSync(output, "");
			await main(
				[],
				{
					...env,
					GITHUB_EVENT_NAME: "merge_group",
					GITHUB_WORKFLOW_REF:
						"Hobo-Labs/HoBo/.github/workflows/release-hobo.yml@refs/heads/main",
					GITHUB_OUTPUT: output,
				},
				{
					routingConfig: JSON.stringify(
						withFields(config, {
							runnerRouting: {
								...config.runnerRouting,
								pin: "auto",
								boxRunner: true,
							},
						}),
					),
					fetch: readPublic,
				},
			);
			assert.match(readFileSync(output, "utf8"), /^box_runner=$/mu);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("routes the whole batch to the verified public standard runner without a capacity claim", async () => {
		const decision = await main([], env, {
			routingConfig: routing("auto"),
			fetch: readPublic,
		});
		assert.deepEqual(
			[decision.tier, decision.runner],
			["github", "ubuntu-24.04"],
		);
		assert.match(decision.reason, /full PR batch.*no verified fleet capacity/u);
	});

	it("fetches the GitHub-hosted queue before choosing a PR batch fallback", async () => {
		const asked: string[] = [];
		const decision = await main([], env, {
			routingConfig: routing("auto"),
			eventPayload: sameRepositoryPayload,
			fetch: hostedQueueFetch([], asked),
		});
		assert.equal(decision.runner, "ubuntu-24.04");
		assert.ok(
			asked.some((path) => path.includes("/actions/runs?")),
			asked.join("\n"),
		);
		assert.ok(
			asked.some((path) => path.includes("/actions/runs/40/jobs")),
			asked.join("\n"),
		);
	});

	it("keeps an unclaimed same-repository PR batch hosted during saturation when the on-demand pool is refusing jobs", async () => {
		const decision = await main([], env, {
			routingConfig: routing("auto"),
			eventPayload: sameRepositoryPayload,
			fetch: hostedQueueFetch([...saturatedHostedJobs, ...refusingOnDemand]),
		});
		assert.deepEqual(
			[decision.tier, decision.runner, decision.refusedBy],
			["github", "ubuntu-24.04", "queue"],
		);
		assert.match(decision.reason, /no idle capacity/u);
		assert.match(decision.reason, /stays on ubuntu-24\.04/u);
	});

	const arcPickup = (waitedSeconds = 5): JsonValue => ({
		run_id: 40,
		status: "completed",
		labels: ["hobo-arc"],
		runner_name: "hobo-arc-1",
		created_at: new Date(
			Date.now() - (60 + waitedSeconds) * 1000,
		).toISOString(),
		started_at: new Date(Date.now() - 60_000).toISOString(),
	});

	it("diverts a saturated same-repository PR batch to Hostinger ARC while Agent37 refuses jobs", async () => {
		const decision = await main([], env, {
			routingConfig: routing("auto"),
			verifyPrBatchCapacity: async (scope) => scope.runner === "hobo-arc",
			eventPayload: sameRepositoryPayload,
			fetch: hostedQueueFetch([
				...saturatedHostedJobs,
				refusingAgent37,
				arcPickup(),
			]),
		});
		assert.deepEqual(
			[decision.tier, decision.runner, decision.refusedBy],
			["external", "hobo-arc", "none"],
		);
		assert.match(
			decision.reason,
			/capacity chose hobo-arc.*hobo-arc has 4 idle runner\(s\) and arc prepaid capacity/u,
		);
	});

	it("keeps a PR batch off an ARC pool whose probe job has waited for hours past the newest hundred runs", async () => {
		const stuckSince = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
		const decision = await main([], env, {
			routingConfig: routing("auto"),
			eventPayload: sameRepositoryPayload,
			fetch: async (url) => {
				const path = String(url);
				if (path === "https://api.github.com/repos/Hobo-Labs/HoBo")
					return Response.json(publicRepo);
				if (path.includes("/actions/workflows/fleet-probe.yml/runs"))
					return Response.json({
						workflow_runs: [
							{
								id: 7,
								path: ".github/workflows/fleet-probe.yml",
								status: "queued",
								created_at: stuckSince,
								updated_at: stuckSince,
							},
						],
					});
				if (path.includes("/actions/runs/7/jobs"))
					return Response.json({
						jobs: [
							{
								run_id: 7,
								status: "queued",
								labels: ["hobo-arc"],
								created_at: stuckSince,
							},
						],
					});
				if (path.includes("/actions/runs/") && path.includes("/jobs"))
					return Response.json({
						jobs: [...saturatedHostedJobs, refusingAgent37],
					});
				if (path.includes("/actions/runs"))
					return Response.json({
						workflow_runs: [
							{
								id: 40,
								path: ".github/workflows/hobo-ci.yml",
								status: "in_progress",
								created_at: new Date().toISOString(),
								updated_at: new Date().toISOString(),
							},
						],
					});
				throw new Error(`unexpected read ${path}`);
			},
		});
		assert.notEqual(decision.runner, "hobo-arc");
		assert.deepEqual(
			[decision.tier, decision.runner],
			["github", "ubuntu-24.04"],
		);
	});

	it("sends a PR batch to an ARC pool whose pickups are spotty only for its sampled share", async () => {
		const spotty = [
			arcPickup(),
			arcPickup(maxWaitSeconds + 60),
			arcPickup(maxWaitSeconds + 60),
			arcPickup(maxWaitSeconds + 60),
		];
		const runners: string[] = [];
		for (let run = 1; run <= 40; run += 1) {
			const decision = await main(
				[],
				{ ...env, GITHUB_RUN_ID: String(1000 + run) },
				{
					routingConfig: routing("auto"),
					verifyPrBatchCapacity: async (scope) => scope.runner === "hobo-arc",
					eventPayload: sameRepositoryPayload,
					fetch: hostedQueueFetch([
						...saturatedHostedJobs,
						refusingAgent37,
						...spotty,
					]),
				},
			);
			runners.push(decision.runner);
		}
		const toArc = runners.filter((runner) => runner === "hobo-arc").length;
		assert.ok(toArc > 0 && toArc < 40, `${toArc} of 40 went to hobo-arc`);
	});

	const trunkPickup = () => ({
		run_id: 40,
		status: "completed",
		labels: ["hobo-trunk"],
		runner_name: "runner-1",
		created_at: new Date(Date.now() - 65_000).toISOString(),
		started_at: new Date(Date.now() - 60_000).toISOString(),
	});

	it("diverts a saturated same-repository PR batch to hobo-trunk when trunkLend lends it and trunk is taking jobs", async () => {
		const decision = await main([], env, {
			routingConfig: routingWithTrunkLend(1),
			eventPayload: sameRepositoryPayload,
			fetch: hostedQueueFetch([...saturatedHostedJobs, trunkPickup()]),
		});
		assert.deepEqual([decision.tier, decision.runner], ["fleet", "hobo-trunk"]);
		assert.match(decision.reason, /no idle capacity/u);
	});

	it("keeps a saturated same-repository PR batch off hobo-trunk when trunkLend is 0", async () => {
		const asked: string[] = [];
		const decision = await main([], env, {
			routingConfig: routingWithTrunkLend(0),
			eventPayload: sameRepositoryPayload,
			fetch: hostedQueueFetch(
				[...saturatedHostedJobs, trunkPickup(), ...refusingOnDemand],
				asked,
			),
		});
		assert.notEqual(decision.runner, "hobo-trunk");
		assert.deepEqual(
			[decision.tier, decision.runner, decision.refusedBy],
			["github", "ubuntu-24.04", "queue"],
		);
		assert.match(decision.reason, /no idle capacity/u);
		assert.ok(
			asked.some((path) => path.includes("/actions/runners?")),
			asked.join("\n"),
		);
	});

	it("diverts a saturated PR batch with trunkLend 0 to hobo when the runner page shows an idle hobo runner", async () => {
		const decision = await main([], env, {
			routingConfig: routingWithTrunkLend(0),
			eventPayload: sameRepositoryPayload,
			fetch: fleetRunnerQueueFetch(runnerPage("hobo", 4, 3)),
		});
		assert.deepEqual([decision.tier, decision.runner], ["fleet", "hobo"]);
		assert.notEqual(decision.runner, "hobo-trunk");
		assert.match(
			decision.reason,
			/GitHub-hosted runners have no idle capacity/u,
		);
		assert.match(decision.reason, /the same-repository PR batch diverts/u);
	});

	it("keeps a saturated PR batch with trunkLend 0 hosted when only hobo-trunk is idle on the runner page", async () => {
		const decision = await main([], env, {
			routingConfig: routingWithTrunkLend(0),
			eventPayload: sameRepositoryPayload,
			fetch: fleetRunnerQueueFetch(runnerPage("hobo-trunk", 4, 0), [
				...saturatedHostedJobs,
				...refusingOnDemand,
			]),
		});
		assert.notEqual(decision.runner, "hobo-trunk");
		assert.deepEqual(
			[decision.tier, decision.runner, decision.refusedBy],
			["github", "ubuntu-24.04", "queue"],
		);
		assert.match(decision.reason, /batch stays on ubuntu-24\.04/u);
	});

	it("keeps the committed policy's PR batches off hobo-trunk", async () => {
		assert.equal(committedRouting.box.trunkLend, 0);
		const decision = await main([], env, {
			routingConfig: routing("auto"),
			eventPayload: sameRepositoryPayload,
			fetch: hostedQueueFetch([...saturatedHostedJobs, trunkPickup()]),
		});
		assert.notEqual(decision.runner, "hobo-trunk");
	});

	it("fails closed when PR-batch hosted queue probe has no token", async () => {
		await assert.rejects(
			main(
				[],
				{ ...env, GITHUB_TOKEN: "" },
				{
					routingConfig: routing("auto"),
					eventPayload: sameRepositoryPayload,
					fetch: readPublic,
				},
			),
			/PR batch hosted-runner public compute evidence is unavailable/u,
		);
	});

	it("falls back to GitHub-hosted when the PR-batch hosted queue probe fails", async () => {
		const decision = await main([], env, {
			routingConfig: routing("auto"),
			eventPayload: sameRepositoryPayload,
			fetch: async (url) => {
				const path = String(url);
				if (path === "https://api.github.com/repos/Hobo-Labs/HoBo")
					return Response.json(publicRepo);
				throw new Error("queue down");
			},
		});
		assert.deepEqual(
			[decision.tier, decision.runner, decision.refusedBy],
			["github", "ubuntu-24.04", "queue"],
		);
		assert.match(decision.reason, /hosted-runner queue probe failed/u);
	});

	it("warns and keeps a saturated same-repository PR batch hosted when the fleet ladder is unavailable", async () => {
		const lines: string[] = [];
		const log = console.log;
		console.log = (...parts: unknown[]) => {
			lines.push(parts.map(String).join(" "));
		};
		let decision: Awaited<ReturnType<typeof main>>;
		try {
			decision = await main([], env, {
				routingConfig: routing("auto"),
				eventPayload: sameRepositoryPayload,
				fetch: hostedQueueFetch([
					...saturatedHostedJobs,
					...refusingOnDemand,
					{
						run_id: 40,
						status: "queued",
						labels: ["hobo"],
						created_at: new Date(Date.now() - 2 * 1000).toISOString(),
					},
				]),
			});
		} finally {
			console.log = log;
		}
		assert.deepEqual(
			[decision.tier, decision.runner, decision.refusedBy],
			["github", "ubuntu-24.04", "queue"],
		);
		assert.match(decision.reason, /no idle capacity/u);
		assert.match(
			decision.reason,
			/same-repository batch stays on ubuntu-24\.04/u,
		);
		assert.ok(
			lines.some(
				(line) =>
					line.startsWith("::warning title=hobo-ci-route-fallback::") &&
					line.includes("same-repository PR batch stays on ubuntu-24.04"),
			),
			lines.join("\n"),
		);
	});

	it("keeps a fork PR batch on GitHub-hosted when GitHub-hosted is saturated", async () => {
		const asked: string[] = [];
		const decision = await main([], env, {
			routingConfig: routing("auto"),
			eventPayload: forkPayload,
			fetch: hostedQueueFetch(saturatedHostedJobs, asked),
		});
		assert.equal(decision.runner, "ubuntu-24.04");
		assert.ok(
			!asked.some((path) => path.includes("/actions/runs")),
			asked.join("\n"),
		);
	});

	it("never gives a fork PR batch a fleet or external label, even with idle prepaid capacity", async () => {
		const idleEverywhere: JsonValue = {
			runners: ["hobo", "hobo-trunk", "hobo-agent37", "boat"].flatMap(
				(label) =>
					(runnerPage(label, 2, 0) as { runners: JsonValue[] }).runners,
			),
		};
		const decision = await main([], env, {
			routingConfig: routingWithTrunkLend(1),
			eventPayload: forkPayload,
			fetch: fleetRunnerQueueFetch(idleEverywhere),
			observePrepaid: async () => ({
				minutesRemaining: 1_000,
				observedAtMs: Date.now(),
			}),
		});
		assert.deepEqual(
			[decision.tier, decision.runner],
			["github", "ubuntu-24.04"],
		);
	});

	it("diverts a saturated same-repository PR batch to idle prepaid external capacity when hobo is busy", async () => {
		const page: JsonValue = {
			runners: [
				...(runnerPage("hobo", 2, 2) as { runners: JsonValue[] }).runners,
				...(runnerPage("boat", 3, 0) as { runners: JsonValue[] }).runners,
			],
		};
		const asked: string[] = [];
		const decision = await main([], env, {
			routingConfig: routing("auto"),
			verifyPrBatchCapacity: async (scope) => scope.runner === "boat",
			eventPayload: sameRepositoryPayload,
			fetch: fleetRunnerQueueFetch(page, [
				...saturatedHostedJobs,
				...healthyPickups("boat"),
			]),
			observePrepaid: async (candidate) => {
				asked.push(candidate.provider);
				return { minutesRemaining: 120, observedAtMs: Date.now() };
			},
		});
		assert.deepEqual([decision.tier, decision.runner], ["boat", "boat"]);
		assert.ok(asked.includes("boat"), asked.join(","));
		assert.ok(
			asked.every((provider) =>
				["agent37", "blacksmith", "depot", "boat"].includes(provider),
			),
			asked.join(","),
		);
		assert.match(decision.reason, /120 prepaid minute\(s\) remain at boat/u);
		const wallet = await main([], env, {
			routingConfig: routing("auto"),
			verifyPrBatchCapacity: async (scope) => scope.runner === "boat",
			eventPayload: sameRepositoryPayload,
			fetch: fleetRunnerQueueFetch(page, [
				...saturatedHostedJobs,
				...refusingOnDemand,
				...healthyPickups("boat"),
			]),
		});
		assert.deepEqual([wallet.tier, wallet.runner], ["boat", "boat"]);
		assert.match(wallet.reason, /boat prepaid capacity/u);
	});

	const routeTokenFetch = (jobs: readonly JsonValue[]): typeof fetch => {
		return async (url) => {
			const path = String(url);
			if (path === "https://api.github.com/repos/Hobo-Labs/HoBo")
				return Response.json(publicRepo);
			if (path.includes("/actions/runners"))
				return Response.json(
					{ message: "Resource not accessible by integration" },
					{ status: 403 },
				);
			if (path.includes("/actions/variables/"))
				return Response.json(
					{ message: "Resource not accessible by integration" },
					{ status: 403 },
				);
			if (path.includes("/actions/runs/") && path.includes("/jobs"))
				return Response.json({ jobs });
			if (path.includes("/actions/runs"))
				return Response.json({
					workflow_runs: [
						{
							id: 40,
							path: ".github/workflows/hobo-ci.yml",
							status: "in_progress",
							created_at: new Date().toISOString(),
							updated_at: new Date().toISOString(),
						},
					],
				});
			throw new Error(`unexpected read ${path}`);
		};
	};
	const issue2943HostedJobs: JsonValue[] = [
		880, 700, 600, 500, 400, 300, 200, 100, 90, 60, 30, 20, 10,
	].map((wait) => ({
		run_id: 40,
		status: "queued",
		labels: ["ubuntu-24.04"],
		created_at: new Date(Date.now() - wait * 1000).toISOString(),
	}));
	const quietly = async <T>(
		run: () => Promise<T>,
	): Promise<{ value: T; lines: string[] }> => {
		const lines: string[] = [];
		const log = console.log;
		console.log = (...parts: unknown[]) => {
			lines.push(parts.map(String).join(" "));
		};
		try {
			return { value: await run(), lines };
		} finally {
			console.log = log;
		}
	};

	it("diverts a saturated same-repository PR batch to the on-demand prepaid Agent37 pool when the route token cannot read the runner list (#2943)", async () => {
		const { value: decision, lines } = await quietly(() =>
			main([], env, {
				routingConfig: routing("auto"),
				verifyPrBatchCapacity: async (scope) => scope.runner === "hobo-agent37",
				eventPayload: sameRepositoryPayload,
				fetch: routeTokenFetch([
					...issue2943HostedJobs,
					...healthyPickups("hobo-agent37"),
				]),
			}),
		);
		assert.deepEqual(
			[decision.tier, decision.runner, decision.slip?.kind],
			["agent37", "hobo-agent37", "unasked"],
		);
		assert.match(
			decision.reason,
			/GitHub-hosted runners have no idle capacity/u,
		);
		assert.match(
			decision.reason,
			/capacity chose hobo-agent37.*hobo-agent37 has 8 idle runner\(s\)/u,
		);
		assert.match(decision.reason, /prepaid capacity/u);
		assert.ok(
			!lines.some(
				(line) =>
					line.startsWith("::warning title=hobo-ci-route-fallback::") &&
					line.includes("stays on ubuntu-24.04"),
			),
			lines.join("\n"),
		);
	});

	it("diverts a saturated same-repository PR batch to hobo on pickup evidence when the route token cannot read the runner list", async () => {
		const pickedUpHobo: JsonValue = {
			run_id: 40,
			status: "in_progress",
			labels: ["hobo"],
			runner_name: "hobo-runner-1",
			created_at: new Date(Date.now() - 65_000).toISOString(),
			started_at: new Date(Date.now() - 60_000).toISOString(),
		};
		const decision = await main([], env, {
			routingConfig: routing("auto"),
			eventPayload: sameRepositoryPayload,
			fetch: routeTokenFetch([...issue2943HostedJobs, pickedUpHobo]),
		});
		assert.deepEqual([decision.tier, decision.runner], ["fleet", "hobo"]);
		assert.match(
			decision.reason,
			/GitHub-hosted runners have no idle capacity/u,
		);
		assert.match(decision.reason, /capacity chose hobo/u);
		assert.match(decision.reason, /hobo has nothing waiting, and in the last/u);
	});

	it("keeps a saturated PR batch off hobo when the unreadable pool has not been seen to pick a job up", async () => {
		const waitingHobo: JsonValue = {
			run_id: 40,
			status: "queued",
			labels: ["hobo"],
			created_at: new Date(
				Date.now() - (maxWaitSeconds + 30) * 1000,
			).toISOString(),
		};
		const decision = await main([], env, {
			routingConfig: routing("auto"),
			eventPayload: sameRepositoryPayload,
			fetch: routeTokenFetch([
				...issue2943HostedJobs,
				waitingHobo,
				...refusingOnDemand,
			]),
		});
		assert.notEqual(decision.runner, "hobo");
	});

	it("counts jobs already waiting for the on-demand pool against its free slots", async () => {
		const decision = await main([], env, {
			routingConfig: routing("auto"),
			verifyPrBatchCapacity: async (scope) => scope.runner === "hobo-agent37",
			eventPayload: sameRepositoryPayload,
			fetch: routeTokenFetch([
				...issue2943HostedJobs,
				...healthyPickups("hobo-agent37"),
				agent37Job(5),
				agent37Job(10),
				agent37Job(15),
			]),
		});
		assert.deepEqual(
			[decision.tier, decision.runner],
			["agent37", "hobo-agent37"],
		);
		assert.match(decision.reason, /hobo-agent37 has 5 idle runner\(s\)/u);
	});

	it("keeps a saturated PR batch hosted when the on-demand pool is refusing jobs or full", async () => {
		const pool: number = config.runnerRouting.externalPools[0].maxRunners;
		const scenarios: JsonValue[][] = [
			[...refusingOnDemand],
			[abandonedAgent37],
			Array.from({ length: pool }, () => agent37Job(5)),
			Array.from({ length: pool }, runningAgent37),
			[
				{ ...(runningAgent37() as object), status: "completed" },
				...Array.from({ length: pool }, () => agent37Job(5)),
			],
			[
				runningAgent37(),
				...Array.from({ length: pool - 1 }, () => agent37Job(5)),
			],
		];
		for (const poolJobs of scenarios) {
			const outcome: { value: RouteDecision; lines: string[] } = await quietly(
				() =>
					main([], env, {
						routingConfig: routing("auto"),
						eventPayload: sameRepositoryPayload,
						fetch: routeTokenFetch([
							...issue2943HostedJobs,
							...poolJobs,
							refusingArc,
						]),
					}),
			);
			const { value: decision, lines } = outcome;
			assert.deepEqual(
				[decision.tier, decision.runner, decision.refusedBy],
				["github", "ubuntu-24.04", "queue"],
			);
			assert.ok(
				lines.some(
					(line) =>
						line.startsWith("::warning title=hobo-ci-route-fallback::") &&
						line.includes("same-repository PR batch stays on ubuntu-24.04"),
				),
				lines.join("\n"),
			);
		}
	});

	it("does not admit the on-demand pool when the job queue cannot be read for it", async () => {
		let runListReads = 0;
		const decision = await main([], env, {
			routingConfig: routing("auto"),
			eventPayload: sameRepositoryPayload,
			fetch: async (url) => {
				const path = String(url);
				if (path.includes("/actions/runs?")) {
					runListReads += 1;
					if (runListReads > 1) throw new Error("queue down");
				}
				return routeTokenFetch(issue2943HostedJobs)(url);
			},
		});
		assert.equal(runListReads, 3);
		assert.deepEqual(
			[decision.tier, decision.runner],
			["github", "ubuntu-24.04"],
		);
		assert.match(
			decision.reason,
			/GitHub-hosted runners have no idle capacity/u,
		);
	});

	it("routes the separate release PR fan-out before its jobs are queued", async () => {
		const release = {
			...env,
			GITHUB_WORKFLOW_REF:
				"Hobo-Labs/HoBo/.github/workflows/release-hobo.yml@refs/pull/1/merge",
		};
		const fallback = await main([], release, {
			routingConfig: routing("auto"),
			fetch: readPublic,
		});
		assert.equal(fallback.runner, "ubuntu-24.04");
		let verified = false;
		const selected = await main([], release, {
			routingConfig: routing("auto"),
			verifyPrBatchCapacity: async (scope) => {
				assert.equal(scope.workflowPath, ".github/workflows/release-hobo.yml");
				assert.equal(
					scope.workflow,
					readFileSync(join(root, scope.workflowPath), "utf8"),
				);
				verified = true;
				return true;
			},
		});
		assert.equal(verified, true);
		assert.equal(selected.runner, "hobo");
	});

	it("passes the exact run and complete workflow to an independently installed claim verifier", async () => {
		let verified = false;
		const decision = await main([], env, {
			routingConfig: routing("auto"),
			fetch: async () => {
				throw new Error("unexpected GitHub read");
			},
			verifyPrBatchCapacity: async (scope) => {
				assert.equal(scope.repositoryId, 1274791462);
				assert.equal(scope.ownerId, 344805935);
				assert.equal(scope.runId, 73);
				assert.equal(scope.runAttempt, 2);
				assert.equal(scope.revision, "a".repeat(40));
				assert.equal(scope.workflowPath, ".github/workflows/hobo-ci.yml");
				assert.equal(scope.runner, "hobo");
				assert.equal(scope.boxRunner, "");
				assert.equal(
					scope.workflow,
					readFileSync(join(root, ".github/workflows/hobo-ci.yml"), "utf8"),
				);
				verified = true;
				return true;
			},
		});
		assert.equal(verified, true);
		assert.deepEqual([decision.tier, decision.runner], ["fleet", "hobo"]);
	});

	it("uses the public fallback when a claim cannot be verified, including an authority error", async () => {
		for (const verify of [
			async () => false,
			async () => {
				throw new Error("unavailable");
			},
		]) {
			const decision = await main([], env, {
				routingConfig: routing("auto"),
				fetch: readPublic,
				verifyPrBatchCapacity: verify,
			});
			assert.equal(decision.runner, "ubuntu-24.04");
		}
	});

	it("does not use a capacity answer returned after the routing decision expires", async () => {
		let clock = 1_000;
		const decision = await main([], env, {
			routingConfig: routing("auto"),
			fetch: readPublic,
			now: () => clock,
			verifyPrBatchCapacity: async (scope) => {
				assert.equal(scope.decisionDeadlineMs, 121_000);
				assert.equal(scope.maxQueueWaitSeconds, 120);
				clock = scope.decisionDeadlineMs;
				return true;
			},
		});
		assert.equal(decision.runner, "ubuntu-24.04");
	});

	it("does not accept a missing run identity or an unverified public repository", async () => {
		let called = false;
		const invalid = { ...env, GITHUB_RUN_ID: "0" };
		const decision = await main([], invalid, {
			routingConfig: routing("auto"),
			fetch: readPublic,
			verifyPrBatchCapacity: async () => {
				called = true;
				return true;
			},
		});
		assert.equal(called, false);
		assert.equal(decision.runner, "ubuntu-24.04");
		for (const repo of [
			{ ...publicRepo, private: true, visibility: "private" },
			{ ...publicRepo, id: 999 },
			{ ...publicRepo, owner: { id: 999 } },
		])
			await assert.rejects(
				main([], env, {
					routingConfig: routing("auto"),
					fetch: async () => Response.json(repo),
				}),
				/public compute evidence is unavailable/u,
			);
		await assert.rejects(
			main([], env, {
				routingConfig: routing("auto"),
				fetch: async () => new Response("", { status: 403 }),
			}),
			/public compute evidence is unavailable/u,
		);
		await assert.rejects(
			main([], env, { routingConfig: "{}", fetch: readPublic }),
			/valid runnerRouting policy/u,
		);
	});

	it("preserves explicit pins without reading public or capacity evidence", async () => {
		for (const pin of ["fleet", "github", "local"]) {
			const decision = await main([], env, {
				routingConfig: routing(pin),
				eventPayload: sameRepositoryPayload,
				fetch: async () => {
					throw new Error("unexpected read");
				},
				verifyPrBatchCapacity: async () => {
					throw new Error("unexpected claim");
				},
			});
			assert.equal(decision.slip?.kind, "unasked");
			assert.equal(
				decision.slip?.kind === "unasked" && decision.slip.why,
				"pinned",
			);
		}
	});

	const legacyFabric = readFileSync(
		join(import.meta.dirname, "fixtures/legacy-hobo-fabric.yml"),
		"utf8",
	);

	it("prevents legacy batch jobs from starting after route failure", () => {
		for (const job of ["lanes", "lanes-privileged"]) {
			const body =
				legacyFabric
					.split(`\n  ${job}:\n`)[1]
					?.split(/\n {2}[A-Za-z0-9_-]+:\n/u)[0] ?? "";
			assert.match(
				body,
				/^ {4}if: \$\{\{ !cancelled\(\) && needs\.route\.result == 'success' && /mu,
				job,
			);
		}
		const gate =
			legacyFabric
				.split("\n  pr-gate:\n")[1]
				?.split(/\n {2}[A-Za-z0-9_-]+:\n/u)[0] ?? "";
		assert.match(
			gate,
			/\[ "\$ROUTE_RESULT" = "success" \] \|\| \{[^}]*exit 1; \}/u,
		);
	});

	it("checks out the exact workflow bytes for legacy Fabric and release batch scopes", () => {
		const release = readFileSync(
			join(root, ".github/workflows/release-hobo.yml"),
			"utf8",
		);
		for (const [name, source] of [
			["hobo-ci.yml", legacyFabric],
			["release-hobo.yml", release],
		] as const) {
			const route =
				source.split("\n  route:")[1]?.split(/\n {2}[A-Za-z0-9_-]+:/u)[0] ?? "";
			assert.ok(
				route.includes(`            .github/workflows/${name}\n`),
				name,
			);
		}
	});

	it("starts consolidated validation only after its relay succeeds and reports validation failure", () => {
		const workflow = readFileSync(
			join(root, ".github/workflows/hobo-ci.yml"),
			"utf8",
		);
		const validate =
			workflow
				.split("\n  validate:\n")[1]
				?.split("\n  relay-validate-parts:\n")[0] ?? "";
		assert.match(
			validate,
			/^ {4}if: \$\{\{ !cancelled\(\) && needs\.relay-validate\.result == 'success' \}\}$/mu,
		);
		const report = workflow.split("\n  required-checks:\n")[1] ?? "";
		assert.match(report, /^ {4}runs-on: ubuntu-latest$/mu);
		assert.match(
			report,
			/^ {4}needs: \[validate, validate-direct, validate-retry, validate-parts, stack-top\]$/mu,
		);
		assert.match(
			report,
			/GATE: >-\s+\$\{\{ needs\.validate-retry\.result == 'success' \|\| needs\.validate-direct\.result == 'success' \|\|\s+\(needs\.validate\.result == 'success' &&/u,
		);
		assert.match(
			report,
			/needs\.validate\.outputs\.local == 'success' && needs\.validate\.outputs\.groups == ''/u,
		);
		assert.match(
			report,
			/needs\.validate\.outputs\.groups != '' && needs\.validate-parts\.result == 'success' &&/u,
		);
		assert.match(report, /steps\.tested\.outcome == 'success'/u);
		assert.match(
			report,
			/^ {4}if: \$\{\{ !cancelled\(\) && needs\.validate\.outputs\.reported != 'true' && /mu,
		);
		assert.match(report, /^ {8}run: \*report-gate$/mu);
		const gate =
			validate.split(
				"      - name: Report the gate under the required check names\n",
			)[1] ?? "";
		assert.match(gate, /^ {8}id: gate$/mu);
		assert.match(gate, /^ {8}continue-on-error: true$/mu);
		assert.match(
			gate,
			/^ {8}if: github\.job == 'validate' && steps\.check\.outcome == 'success' && steps\.distribute\.outputs\.groups == '' && \(github\.event_name == 'merge_group' \|\| github\.event\.pull_request\.head\.repo\.full_name == github\.repository\)$/mu,
		);
		assert.match(gate, /^ {10}GATE: "true"$/mu);
		assert.match(gate, /^ {10}REPORT_GATE_JOB: PR impact gate$/mu);
		assert.match(
			gate,
			/conclusion=failure\n[^\n]*\[ "\$GATE" = true \] && conclusion=success/u,
		);
		assert.match(gate, /\[ "\$conclusion" = success \]/u);
		assert.match(
			validate,
			/^ {6}reported: \$\{\{ steps\.gate\.outputs\.reported \}\}$/mu,
		);
		assert.match(validate, /^ {6}checks: write$/mu);
		const record =
			validate.split(
				"      - name: Record the successfully tested PR tree\n",
			)[1] ?? "";
		assert.match(
			record.split("      - name: Upload")[0] ?? "",
			/steps\.check\.outcome == 'success'/u,
		);
	});

	it("reports the actual gate conclusion under all legacy names for queue admission", () => {
		const workflow = readFileSync(
			join(root, ".github/workflows/hobo-ci.yml"),
			"utf8",
		);
		const report =
			workflow.split(
				"      - name: Report the gate under the required check names\n",
			)[1] ?? "";
		const shell = report
			.split("        run: &report-gate |\n")[1]
			?.split("\n\n")[0]
			?.replace(/^ {10}/gmu, "");
		assert.ok(shell);
		const directory = mkdtempSync(
			join(tmpdir(), "hobo-report-required-checks-"),
		);
		try {
			const log = join(directory, "checks.jsonl");
			const output = join(directory, "github-output");
			writeFileSync(
				join(directory, "curl"),
				'#!/usr/bin/env bash\nbody="$(sjq -c --no-od .)" || exit 2\nprintf \'%s\\n\' "$body" >> "$CHECK_LOG"\nif [[ "$body" == *"$FAIL_CHECK"* && -n "$FAIL_CHECK" ]]; then exit 22; fi\n',
				{ mode: 0o755 },
			);
			for (const [gate, failedReport, gateJob] of [
				["true", "", ""],
				["false", "", ""],
				["failure", "", ""],
				["true", "Secret scan", ""],
				["true", "", "PR impact gate"],
			]) {
				writeFileSync(log, "");
				writeFileSync(output, "");
				const result: SpawnSyncReturns<string> = spawnSync(
					"bash",
					["--noprofile", "--norc", "-c", shell],
					{
						encoding: "utf8",
						env: {
							PATH: `${directory}:${process.env.PATH ?? ""}`,
							GATE: gate,
							HEAD_SHA: "a".repeat(40),
							GH_TOKEN: "fixture",
							GITHUB_API_URL: "http://localhost",
							GITHUB_REPOSITORY: "local/fabric",
							CHECK_LOG: log,
							FAIL_CHECK: failedReport,
							REPORT_GATE_JOB: gateJob,
							GITHUB_OUTPUT: output,
						},
					},
				);
				assert.equal(
					result.status,
					gate === "true" && !failedReport ? 0 : 1,
					result.stderr,
				);
				assert.equal(
					readFileSync(output, "utf8"),
					gate === "true" && !failedReport ? "reported=true\n" : "",
				);
				const checks = readFileSync(log, "utf8")
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line));
				assert.deepEqual(checks.map((check) => check.name).sort(), [
					"CI fabric contract guard",
					"CI runner image (mise oci)",
					...(gateJob ? [gateJob] : []),
					"Secret scan",
					"artifact signing and install verification",
					"hobo dev cold loop (offline <=60s)",
				]);
				for (const check of checks) {
					assert.equal(check.head_sha, "a".repeat(40));
					assert.equal(
						check.conclusion,
						gate === "true" ? "success" : "failure",
					);
					if (check.name === "hobo dev cold loop (offline <=60s)")
						assert.match(check.output.summary, /runs on demand/u);
				}
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("uses the complete merge-group plan when checkpoint verification expires", () => {
		const directory = mkdtempSync(
			join(tmpdir(), "hobo-verify-checkpoint-timeout-"),
		);
		try {
			const plan = "pr-gate-validation,workspace-tests:0/1";
			mkdirSync(join(directory, "scripts/ci"), { recursive: true });
			writeFileSync(
				join(directory, "scripts/ci/ci-lanes.mts"),
				`if (process.argv[2] === "plan") {
	console.log(JSON.stringify({ buckets: [{ lanes: ${JSON.stringify(plan)} }], privileged: [] }));
} else {
	console.log(process.argv[3]);
}
`,
			);
			writeFileSync(
				join(directory, "timeout"),
				`#!/usr/bin/env bash
[[ "$1" == 10s && "$5" == verify ]] || exit 2
printf '%s\\n' pr-gate-validation
exit "$VERIFY_STATUS"
`,
				{ mode: 0o755 },
			);
			for (const status of [0, 124]) {
				const result: SpawnSyncReturns<string> = spawnSync(
					process.execPath,
					["--no-warnings", join(root, "scripts/ci/workflow.mts"), "verify"],
					{
						cwd: directory,
						encoding: "utf8",
						env: {
							PATH: `${directory}:${process.env.PATH ?? ""}`,
							EVENT_NAME: "merge_group",
							MERGE_GROUP_BASE_SHA: "a".repeat(40),
							PROVEN_LANE_CHECKPOINT: "fixture",
							VERIFY_STATUS: String(status),
							GITHUB_OUTPUT: join(directory, "outputs"),
						},
					},
				);
				assert.equal(result.status, 0, result.stderr);
				assert.equal(
					result.stdout.split("\n")[1],
					`--lanes=${status === 0 ? "pr-gate-validation" : plan}`,
					result.stdout,
				);
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
});
