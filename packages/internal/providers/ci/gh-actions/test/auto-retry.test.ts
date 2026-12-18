import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { create } from "@bufbuild/protobuf";
import {
	type MachineEvent,
	type RelayJobAnswer,
	RunnerRouteEventSchema,
	type RunnerRouteRequest,
	RunnerRouteRequestSchema,
} from "@hobo/ci-core";
import type { InsightJob, InsightRun } from "@hobo/ci-core/insights";
import { SqliteInsightStore } from "@hobo/ci-core/insights/history-sqlite";
import {
	InMemoryRouteFactsSource,
	InMemoryRouteJournal,
} from "@hobo/ci-core/runner-order/testing";
import { describe, expect, it } from "vitest";
import {
	type AutoRetryDeps,
	autoRetryRun,
	DECISION_READ_LIMIT,
	githubCheckRunAnnotations,
	githubRerunJob,
	InMemoryRetryLedger,
	jobRetriedJson,
	machineEventDisconnects,
	parseJobRetried,
	RETRY_PENDING_LEASE_MS,
	type RerunJob,
	RetryRouteFacts,
	RetryRowRejection,
	retryLedgerConformance,
	routeRetryFor,
	SqliteRetryLedger,
	testJobRetried,
} from "../src/auto-retry.js";
import { InsightIngest, isRelayJob } from "../src/insight-ingest.js";
import { answerRelayJob } from "../src/runner-order-catalog.js";
import { InMemoryRunnerOrderSource } from "../src/runner-order-testing.js";
import {
	GithubSimulator,
	simulatorTransport,
} from "./support/github-simulator/index.js";

const REPO = "octo/app";
const ACCOUNT = "acct-1";
const T0 = Date.UTC(2026, 10, 16, 12);
const MINUTE = 60_000;
const ORDER_RETRY_OTHER =
	'{"steps":[{"key":"github"},{"key":"blacksmith"}],"retry":{"enabled":true,"runner":"other","max":2}}';

function job(
	init: Partial<InsightJob> & Pick<InsightJob, "id" | "name">,
): InsightJob {
	return {
		labels: ["ubuntu-24.04"],
		conclusion: "failure",
		queuedAtMs: T0,
		startedAtMs: T0 + MINUTE,
		completedAtMs: T0 + 2 * MINUTE,
		steps: [{ name: "Set up job", number: 1, conclusion: "failure" }],
		billed: true,
		...init,
	};
}

function run(init: Partial<InsightRun> = {}): InsightRun {
	return {
		id: 9001,
		attempt: 1,
		repository: REPO,
		workflow: "ci",
		workflowPath: ".github/workflows/ci.yml",
		event: "push",
		branch: "main",
		defaultBranch: "main",
		headSha: "abc",
		actor: "octocat",
		conclusion: "failure",
		createdAtMs: T0,
		completedAtMs: T0 + 3 * MINUTE,
		jobs: [
			job({
				id: 1,
				name: "route",
				labels: ["hobo-relay"],
				conclusion: "success",
				relay: true,
				steps: [],
			}),
			job({ id: 2, name: "build" }),
		],
		...init,
	};
}

function decided(
	init: Readonly<{
		jobId?: string;
		runner?: string;
		step?: string;
		machineId?: string;
		attempt?: number;
	}> = {},
) {
	return create(RunnerRouteEventSchema, {
		type: "runner.route.Decided",
		accountId: ACCOUNT,
		atMs: T0 + 30_000,
		request: create(RunnerRouteRequestSchema, {
			repository: REPO,
			private: true,
			event: "push",
			runId: 9001n,
			runAttempt: init.attempt ?? 1,
			job: "route",
			inputs: [{ key: "github", labels: ["ubuntu-24.04"] }],
		}),
		decision: {
			outcome: "routed",
			runner: init.runner ?? "ubuntu-24.04",
			step: init.step ?? "github",
			machineId: init.machineId ?? "",
		},
		mode: "relay",
		node: "node-1",
		jobId: init.jobId ?? "relay-1",
	});
}

function setup(
	options: Readonly<{
		order?: string;
		annotations?: readonly string[];
		events?: readonly MachineEvent[];
		rerunStatus?: number;
	}> = {},
) {
	const journal = new InMemoryRouteJournal();
	const ledger = new InMemoryRetryLedger();
	const reruns: { repository: string; jobId: number; rows: number }[] = [];
	const rerun: RerunJob = async (repository, jobId) => {
		reruns.push({ repository, jobId, rows: ledger.rows.length });
		const status = options.rerunStatus ?? 201;
		return { ok: status === 201, status };
	};
	const deps: AutoRetryDeps = {
		accountId: ACCOUNT,
		nowMs: T0 + 4 * MINUTE,
		journal,
		ledger,
		order: new InMemoryRunnerOrderSource(
			new Map([[REPO, options.order ?? ORDER_RETRY_OTHER]]),
		),
		annotations: async () => options.annotations ?? [],
		machineDisconnects: machineEventDisconnects(
			async () => options.events ?? [],
		),
		rerun,
	};
	return { deps, journal, ledger, reruns };
}

describe("autoRetryRun", () => {
	it("re-runs the relay job of a job that failed before its own steps, writing the row first", async () => {
		const { deps, journal, ledger, reruns } = setup();
		await journal.record(decided());
		const outcome = await autoRetryRun(run(), deps);
		expect(outcome).toMatchObject({
			retried: true,
			status: 201,
			row: {
				type: "job.retried",
				attempt: 1,
				relayJobId: 1,
				relayJob: "route",
				jobId: 2,
				kind: "runner_start",
				target: "other",
				failedStep: "github",
			},
		});
		expect(reruns).toEqual([{ repository: REPO, jobId: 1, rows: 1 }]);
		expect(ledger.rows).toHaveLength(1);
	});

	it("retries once for a webhook delivered twice", async () => {
		const { deps, journal, reruns } = setup();
		await journal.record(decided());
		const [first, second] = await Promise.all([
			autoRetryRun(run(), deps),
			autoRetryRun(run(), deps),
		]);
		const third = await autoRetryRun(run(), deps);
		expect([first, second].filter((outcome) => outcome.retried)).toHaveLength(
			1,
		);
		expect(third).toEqual({ retried: false, reason: "already_retried" });
		expect(reruns).toHaveLength(1);
	});

	it("retries at most the policy's maximum per run, and never more than twice", async () => {
		const { deps, journal, reruns } = setup();
		for (const attempt of [1, 2, 3])
			await journal.record(decided({ attempt, jobId: `relay-${attempt}` }));
		const outcomes = [];
		for (const attempt of [1, 2, 3])
			outcomes.push(await autoRetryRun(run({ attempt }), deps));
		expect(outcomes.map((outcome) => outcome.retried)).toEqual([
			true,
			true,
			false,
		]);
		expect(outcomes[2]).toEqual({ retried: false, reason: "run_limit" });
		expect(reruns).toHaveLength(2);
	});

	it("leaves a job that failed in its own steps alone", async () => {
		const { deps, journal, reruns } = setup();
		await journal.record(decided());
		const ownFailure = run({
			jobs: [
				run().jobs[0] ?? job({ id: 1, name: "route" }),
				job({
					id: 2,
					name: "build",
					steps: [
						{ name: "Set up job", number: 1, conclusion: "success" },
						{ name: "Test", number: 2, conclusion: "failure" },
					],
				}),
			],
		});
		expect(await autoRetryRun(ownFailure, deps)).toEqual({
			retried: false,
			reason: "own_failure",
		});
		expect(reruns).toHaveLength(0);
	});

	it("does not retry when one of the routed jobs failed on its own", async () => {
		const { deps, journal } = setup();
		await journal.record(decided());
		const ranTests = job({
			id: 3,
			name: "test",
			steps: [{ name: "Test", number: 2, conclusion: "failure" }],
		});
		const mixed = run({ jobs: [...run().jobs, ranTests] });
		expect(await autoRetryRun(mixed, deps)).toEqual({
			retried: false,
			reason: "own_failure",
		});
	});

	const ranTests: InsightJob["steps"] = [
		{ name: "Set up job", number: 1, conclusion: "success" },
		{ name: "Test", number: 2, conclusion: "failure" },
	];

	it("retries a job whose machine disconnected while it ran", async () => {
		const { deps, journal } = setup({
			events: [
				{
					type: "machine.disconnected",
					accountId: ACCOUNT,
					machineId: "m-1",
					atMs: T0 + 90_000,
					by: "octocat",
					signerKeyId: "key-1",
					detail: "studio went offline.",
				},
			],
		});
		await journal.record(
			decided({
				runner: "hobo-machine-m-1",
				step: "machine",
				machineId: "m-1",
			}),
		);
		const lost = run({
			jobs: [
				run().jobs[0] ?? job({ id: 1, name: "route" }),
				job({
					id: 2,
					name: "build",
					labels: ["hobo-machine-m-1"],
					steps: ranTests,
				}),
			],
		});
		expect(await autoRetryRun(lost, deps)).toMatchObject({
			retried: true,
			row: {
				kind: "machine_lost",
				failedStep: "machine",
				failedMachineId: "m-1",
			},
		});
	});

	it("retries a job GitHub says lost its runner", async () => {
		const { deps, journal } = setup({
			annotations: [
				"The self-hosted runner: box-1 lost communication with the server.",
			],
		});
		await journal.record(decided());
		const lost = run({
			jobs: [
				run().jobs[0] ?? job({ id: 1, name: "route" }),
				job({ id: 2, name: "build", steps: ranTests }),
			],
		});
		expect(await autoRetryRun(lost, deps)).toMatchObject({
			retried: true,
			row: { kind: "runner_lost" },
		});
	});

	it("skips what it cannot or may not retry", async () => {
		const off = setup({ order: '{"steps":[{"key":"github"}]}' });
		await off.journal.record(decided());
		expect(await autoRetryRun(run(), off.deps)).toEqual({
			retried: false,
			reason: "off",
		});

		const plain = setup();
		expect(await autoRetryRun(run(), plain.deps)).toEqual({
			retried: false,
			reason: "no_relay_decision",
		});
		await plain.journal.record(decided());
		expect(
			await autoRetryRun(run({ conclusion: "success" }), plain.deps),
		).toEqual({ retried: false, reason: "not_failed" });
		expect(
			await autoRetryRun(
				run({ jobs: [job({ id: 2, name: "build" })] }),
				plain.deps,
			),
		).toEqual({ retried: false, reason: "no_relay_job" });
		expect(
			await autoRetryRun(
				run({
					jobs: [
						run().jobs[0] ?? job({ id: 1, name: "route" }),
						job({ id: 2, name: "build", labels: ["depot-ubuntu-24.04"] }),
					],
				}),
				plain.deps,
			),
		).toEqual({ retried: false, reason: "no_routed_failure" });

		const two = setup();
		await two.journal.record(decided({ jobId: "relay-1" }));
		await two.journal.record(decided({ jobId: "relay-2" }));
		expect(await autoRetryRun(run(), two.deps)).toEqual({
			retried: false,
			reason: "several_relays",
		});

		const broken = setup({ order: '{"steps":[]}' });
		await broken.journal.record(decided());
		expect(await autoRetryRun(run(), broken.deps)).toEqual({
			retried: false,
			reason: "broken_order",
		});
	});

	it("stops at the account's daily cap", async () => {
		const { deps, journal, ledger } = setup();
		await journal.record(decided());
		for (let index = 0; index < 100; index += 1)
			await ledger.claim(
				testJobRetried({ runId: 1 + index, atMs: T0 - MINUTE }),
			);
		expect(await autoRetryRun(run(), deps)).toEqual({
			retried: false,
			reason: "daily_limit",
		});
	});

	it("keeps the row when GitHub refuses the re-run, so a redelivery does not try again, and counts it against no limit", async () => {
		const { deps, journal, ledger } = setup({ rerunStatus: 403 });
		await journal.record(decided());
		expect(await autoRetryRun(run(), deps)).toMatchObject({
			retried: false,
			reason: "rerun_refused",
			status: 403,
			row: { rerun: "refused", rerunStatus: 403 },
		});
		expect(ledger.rows).toHaveLength(1);
		expect(await autoRetryRun(run(), deps)).toEqual({
			retried: false,
			reason: "already_retried",
		});
		expect(await ledger.countSince(ACCOUNT, 0)).toBe(0);
	});

	it("asks again on a redelivery when GitHub gave no answer or a server error, once", async () => {
		const journal = new InMemoryRouteJournal();
		await journal.record(decided());
		const ledger = new InMemoryRetryLedger();
		const replies = [0, 502, 201];
		const asked: number[] = [];
		const { deps } = setup();
		const flaky: AutoRetryDeps = {
			...deps,
			journal,
			ledger,
			rerun: async (_repository, jobId) => {
				asked.push(jobId);
				const status = replies.shift() ?? 201;
				return { ok: status === 201, status };
			},
		};
		expect(await autoRetryRun(run(), flaky)).toMatchObject({
			retried: false,
			reason: "rerun_failed",
			status: 0,
			row: { rerun: "failed" },
		});
		expect(await autoRetryRun(run(), flaky)).toMatchObject({
			retried: false,
			reason: "rerun_failed",
			status: 502,
		});
		const [third, fourth] = await Promise.all([
			autoRetryRun(run(), flaky),
			autoRetryRun(run(), flaky),
		]);
		expect([third, fourth].filter((outcome) => outcome.retried)).toHaveLength(
			1,
		);
		expect(asked).toEqual([1, 1, 1]);
		expect(ledger.rows).toEqual([
			expect.objectContaining({ rerun: "started", rerunStatus: 201 }),
		]);
		expect(await autoRetryRun(run(), flaky)).toEqual({
			retried: false,
			reason: "already_retried",
		});
	});

	it("takes back a row left pending by a relay that died before GitHub answered, once its lease ran out", async () => {
		const { deps, journal, ledger, reruns } = setup();
		await journal.record(decided());
		await expect(
			autoRetryRun(run(), {
				...deps,
				rerun: async () => {
					throw new Error("process killed");
				},
			}),
		).rejects.toThrow("process killed");
		expect(ledger.rows).toEqual([
			expect.objectContaining({ rerun: "pending", atMs: deps.nowMs }),
		]);
		const soon = deps.nowMs + RETRY_PENDING_LEASE_MS - 1;
		expect(await autoRetryRun(run(), { ...deps, nowMs: soon })).toEqual({
			retried: false,
			reason: "already_retried",
		});
		expect(reruns).toHaveLength(0);
		const late = { ...deps, nowMs: deps.nowMs + RETRY_PENDING_LEASE_MS };
		const outcomes = await Promise.all([
			autoRetryRun(run(), late),
			autoRetryRun(run(), late),
		]);
		expect(outcomes.filter((outcome) => outcome.retried)).toHaveLength(1);
		expect(reruns).toHaveLength(1);
		expect(ledger.rows).toEqual([
			expect.objectContaining({ rerun: "started", atMs: late.nowMs }),
		]);
	});

	it("finds a run's decision below the first page of a busy repository's journal", async () => {
		const { deps, journal, reruns } = setup();
		await journal.record(decided({ jobId: "relay-1" }));
		for (let index = 0; index < DECISION_READ_LIMIT + 50; index += 1)
			await journal.record(
				create(RunnerRouteEventSchema, {
					...decided({ jobId: `other-${index}` }),
					atMs: T0 + MINUTE + index,
					request: create(RunnerRouteRequestSchema, {
						repository: REPO,
						runId: 7000 + index,
						runAttempt: 1,
						job: "route",
					}),
				}),
			);
		expect(await autoRetryRun(run(), deps)).toMatchObject({ retried: true });
		expect(reruns).toHaveLength(1);
	});
});

describe("job.retried record", () => {
	const fixtures = new URL(
		"../../../../ci/core/data-models/fixtures/job_retried/",
		import.meta.url,
	);

	it("parses every valid fixture and rejects every invalid one", () => {
		const valid = readdirSync(new URL("valid/", fixtures));
		const invalid = readdirSync(new URL("invalid/", fixtures));
		expect(valid.length).toBeGreaterThan(3);
		for (const name of valid) {
			const row = parseJobRetried(
				readFileSync(new URL(`valid/${name}`, fixtures), "utf8"),
			);
			expect(Object.isFrozen(row), name).toBe(true);
			expect(parseJobRetried(jobRetriedJson(row)), name).toEqual(row);
		}
		for (const name of invalid)
			expect(
				() =>
					parseJobRetried(
						readFileSync(new URL(`invalid/${name}`, fixtures), "utf8"),
					),
				name,
			).toThrow();
	});

	it("is the generated protobuf record", () => {
		const row = testJobRetried();
		expect(row.$typeName).toBe("hobo.ci.JobRetried");
		expect(JSON.parse(jobRetriedJson(row))).toMatchObject({
			type: "job.retried",
			rerun: "pending",
		});
		expect(() =>
			testJobRetried({ rerun: "started", rerunStatus: 403 }),
		).toThrow(RetryRowRejection);
	});
});

describe("the retry in the next decision", () => {
	function request(attempt: number, relayJob = "route"): RunnerRouteRequest {
		return create(RunnerRouteRequestSchema, {
			repository: "Octo/App",
			runId: 9001n,
			runAttempt: attempt,
			job: relayJob,
		});
	}

	it("gives the attempt after a retried one its failed step, machine and target", async () => {
		const ledger = new InMemoryRetryLedger();
		await ledger.claim(
			testJobRetried({
				target: "same",
				failedStep: "machine",
				failedMachineId: "m-1",
			}),
		);
		expect(await routeRetryFor(ledger, request(2))).toEqual({
			target: "same",
			failedStep: "machine",
			failedMachineId: "m-1",
		});
		expect(await routeRetryFor(ledger, request(1))).toBeUndefined();
		expect(await routeRetryFor(ledger, request(3))).toBeUndefined();
		expect(
			await routeRetryFor(ledger, request(2, "other-relay")),
		).toBeUndefined();
	});

	it("adds the retry to the facts the relay walks with", async () => {
		const ledger = new InMemoryRetryLedger();
		await ledger.claim(testJobRetried({ target: "other" }));
		const facts = new RetryRouteFacts(new InMemoryRouteFactsSource(), ledger);
		expect((await facts.facts(request(2), T0)).retry).toEqual({
			target: "other",
			failedStep: "github",
			failedMachineId: undefined,
		});
		expect((await facts.facts(request(1), T0)).retry).toBeUndefined();
	});
});

describe("retry ledger", () => {
	it("keeps its rules in memory", () =>
		retryLedgerConformance(() => new InMemoryRetryLedger()));

	it("keeps its rules on SQLite", () =>
		retryLedgerConformance(
			() => new SqliteRetryLedger(new DatabaseSync(":memory:")),
		));

	it("writes one row when two claims race through one handle", async () => {
		const ledger = new SqliteRetryLedger(new DatabaseSync(":memory:"));
		const claims = await Promise.all([
			ledger.claim(testJobRetried()),
			ledger.claim(testJobRetried({ atMs: 2_000 })),
		]);
		expect(claims.filter(Boolean)).toHaveLength(1);
		expect(await ledger.forRun(REPO, 9001)).toHaveLength(1);
	});

	it("refuses a row that breaks its shape", async () => {
		await expect(
			new InMemoryRetryLedger().claim({ ...testJobRetried(), runId: 0 }),
		).rejects.toThrow();
	});
});

describe("GitHub reads and writes", () => {
	it("recognises a relay job as insight ingest does", () => {
		expect(isRelayJob("build", ["hobo-relay"])).toBe(true);
		expect(isRelayJob("route", ["ubuntu-latest"])).toBe(true);
		expect(isRelayJob("router-tests", ["ubuntu-latest"])).toBe(false);
		expect(isRelayJob("route (linux)", ["ubuntu-latest"])).toBe(true);
		expect(isRelayJob("Relay", ["ubuntu-latest"])).toBe(true);
		expect(isRelayJob("route-lint", ["ubuntu-latest"])).toBe(false);
		expect(isRelayJob("relay-tests", ["ubuntu-latest"])).toBe(false);
		expect(isRelayJob("relay_build", ["ubuntu-latest"])).toBe(false);
		expect(isRelayJob("route / docs", ["ubuntu-latest"])).toBe(false);
	});

	it("reads no annotations from a failed read, and status 0 from a network failure", async () => {
		const broken = {
			request: async () => {
				throw new Error("offline");
			},
		};
		const refused = {
			request: async () => new Response("{}", { status: 403 }),
		};
		expect(await githubCheckRunAnnotations(broken, 1)(REPO, 2)).toEqual([]);
		expect(await githubCheckRunAnnotations(refused, 1)(REPO, 2)).toEqual([]);
		expect(await githubRerunJob(broken, 1)(REPO, 2)).toEqual({
			ok: false,
			status: 0,
		});
	});
});

function withJobRerun(sim: GithubSimulator): GithubSimulator["fetch"] {
	const base = sim.fetch;
	const adapted: typeof fetch = async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : input);
		const match =
			/^\/repos\/([^/]+\/[^/]+)\/actions\/jobs\/(\d+)\/rerun$/u.exec(
				url.pathname,
			);
		if (!match || (init?.method ?? "GET") !== "POST") return base(input, init);
		const relay = sim.state.jobs.get(Number(match[2]));
		if (!relay) return Response.json({ message: "Not Found" }, { status: 404 });
		const others = [...sim.state.jobs.values()].filter(
			(other) =>
				other.runId === relay.runId &&
				other.runAttempt === relay.runAttempt &&
				other.id !== relay.id,
		);
		if (!others.every((other) => other.needs.includes(relay.name)))
			return Response.json({ message: "not modelled" }, { status: 501 });
		return base(
			`${sim.baseUrl}/repos/${match[1]}/actions/runs/${relay.runId}/rerun`,
			{
				method: "POST",
			},
		);
	};
	return adapted;
}

function outputsOf(answer: RelayJobAnswer): ReadonlyMap<string, string> {
	return new Map(answer.outputs.map((value) => [value.name, value.value]));
}

function relayLoop() {
	const sim = new GithubSimulator();
	const fetchWithJobRerun = withJobRerun(sim);
	const github = {
		request: simulatorTransport(sim).request,
	};
	const transport = {
		request: (
			installationId: number,
			path: string,
			method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" = "GET",
			body?: string,
		) =>
			path.includes("/actions/jobs/") && method === "POST"
				? fetchWithJobRerun(`${sim.baseUrl}${path}`, { method })
				: github.request(installationId, path, method, body),
	};
	const db = new DatabaseSync(":memory:");
	const store = new SqliteInsightStore(db);
	const ingest = new InsightIngest(store);
	const journal = new InMemoryRouteJournal();
	const ledger = new SqliteRetryLedger(db);
	const order = new InMemoryRunnerOrderSource(
		new Map([[REPO, ORDER_RETRY_OTHER]]),
	);
	const facts = new RetryRouteFacts(new InMemoryRouteFactsSource(), ledger);
	const outcomes: Awaited<ReturnType<typeof autoRetryRun>>[] = [];
	const decisions: string[] = [];
	sim.registerRunner({ name: "relay-node", labels: ["hobo-relay"] });
	sim.registerRunner({ name: "gh-1", labels: ["ubuntu-24.04"] });
	sim.registerRunner({
		name: "bs-1",
		labels: ["blacksmith-2vcpu-ubuntu-2404"],
	});

	const handler = async (request: Request): Promise<Response> => {
		const event = request.headers.get("x-github-event") ?? "";
		const body = await request.text();
		const stored = await ingest.deliver(event, body);
		const action = JSON.parse(body).action;
		if (event === "workflow_run" && action === "completed" && stored)
			outcomes.push(
				await autoRetryRun(stored, {
					accountId: ACCOUNT,
					nowMs: sim.nowMs(),
					journal,
					ledger,
					order,
					annotations: githubCheckRunAnnotations(transport, 1),
					machineDisconnects: async () => [],
					rerun: githubRerunJob(transport, 1),
				}),
			);
		return new Response(null, { status: 202 });
	};

	const answerRelay = async (): Promise<string> => {
		const claimed = sim.claim("relay-node");
		if (!claimed) throw new Error("no relay job to claim");
		const answer = await answerRelayJob(sim.relayJobMessage(claimed.id), {
			order,
			facts,
			journal,
			nowMs: sim.nowMs(),
			mode: "relay",
			node: "relay-1",
			accountId: ACCOUNT,
			checks: undefined,
		});
		const runner = outputsOf(answer).get("runner") ?? "";
		decisions.push(runner);
		sim.complete(claimed.id, {
			conclusion: answer.conclusion === "succeeded" ? "success" : "failure",
			outputs: outputsOf(answer),
		});
		return runner;
	};

	const queueRun = () => {
		const relay = sim.queueJob({
			repository: REPO,
			name: "route",
			labels: ["hobo-relay"],
			inputs: new Map([
				["github", "ubuntu-24.04"],
				["blacksmith", "blacksmith-2vcpu-ubuntu-2404"],
			]),
		});
		sim.queueJob({
			repository: REPO,
			name: "build",
			runId: relay.runId,
			labels: ["${{ needs.route.outputs.runner }}"],
			needs: ["route"],
		});
		return relay.runId;
	};

	return { sim, handler, answerRelay, queueRun, outcomes, decisions, ledger };
}

describe("automatic retry against the GitHub simulator", () => {
	it("R10: a job that failed before its steps is retried once for a webhook delivered twice, and the relay decides again", async () => {
		const loop = relayLoop();
		const { sim } = loop;
		const runId = loop.queueRun();
		expect(await loop.answerRelay()).toBe("ubuntu-24.04");
		const build = sim.claim("gh-1");
		expect(build?.name).toBe("build");
		sim.advance(MINUTE);
		sim.complete(build?.id ?? 0, {
			conclusion: "failure",
			steps: [{ name: "Set up job", conclusion: "failure" }],
		});
		await sim.deliver(loop.handler);
		expect(loop.outcomes).toMatchObject([
			{ retried: true, row: { kind: "runner_start", target: "other" } },
		]);

		const completed = sim
			.deliveries()
			.filter((delivery) => delivery.event === "workflow_run");
		expect(completed).toHaveLength(1);
		sim.redeliver(completed[0]?.id ?? "");
		await sim.deliver(loop.handler);
		expect(loop.outcomes.map((outcome) => outcome.retried)).toEqual([
			true,
			false,
		]);
		expect(loop.outcomes[1]).toEqual({
			retried: false,
			reason: "already_retried",
		});
		const reruns = sim
			.requests()
			.filter(
				(request) => request.method === "POST" && /rerun/u.test(request.path),
			);
		expect(reruns).toHaveLength(1);

		expect(await loop.answerRelay()).toBe("blacksmith-2vcpu-ubuntu-2404");
		const again = sim
			.jobs()
			.find((one) => one.name === "build" && one.runAttempt === 2);
		expect(again).toMatchObject({
			runId,
			status: "queued",
			labels: ["blacksmith-2vcpu-ubuntu-2404"],
		});
		expect(await loop.ledger.forRun(REPO, runId)).toHaveLength(1);
	});

	it("R12: re-running failed jobs keeps the label the relay chose and asks no relay", async () => {
		const loop = relayLoop();
		const { sim } = loop;
		const runId = loop.queueRun();
		await loop.answerRelay();
		const build = sim.claim("gh-1");
		sim.complete(build?.id ?? 0, {
			conclusion: "failure",
			steps: [
				{ name: "Set up job", conclusion: "success" },
				{ name: "Test", conclusion: "failure" },
			],
		});
		await sim.deliver(loop.handler);
		expect(loop.outcomes).toEqual([{ retried: false, reason: "own_failure" }]);
		const rerun = await sim.fetch(
			`${sim.baseUrl}/repos/${REPO}/actions/runs/${runId}/rerun-failed-jobs`,
			{ method: "POST" },
		);
		expect(rerun.status).toBe(201);
		const attempt2 = sim.jobs().filter((one) => one.runAttempt === 2);
		expect(attempt2.map((one) => [one.name, one.labels])).toEqual([
			["build", ["ubuntu-24.04"]],
		]);
		expect(loop.decisions).toHaveLength(1);
	});
});
