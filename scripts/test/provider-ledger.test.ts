import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
	githubReader,
	JOB_PAGE_SIZE,
	jobMinutes,
	ledgerLabels,
	ledgerMessage,
	ledgerState,
	probeLabels,
	RATE_RESERVE,
	RateReserveReached,
	READ_MAX_DELAY_MS,
	retryDelayMs,
	saveLedger,
	scanProviderLedger,
	unroutedWorkflows,
	WORKFLOWS_DIR,
} from "../ci/provider-ledger.mts";
import {
	type ExternalCandidate,
	externalCandidates,
	type JsonValue,
	LEDGER_RESERVE_MINUTES_PER_SLOT,
	ledgerObservation,
	PROVIDER_LEDGER_KIND,
	parseProviderLedger,
	prepaidVerdict,
	providerLedgerObserver,
	routeSettings,
	selfHostedLadder,
	utcMonth,
} from "../ci/route-runner.mts";
import { readRunnerRouting } from "../ci/runner-routing.mts";

const config = readFileSync(
	new URL("../../.hobo/ci.json", import.meta.url),
	"utf8",
);
const NOW = Date.parse("2026-12-15T12:00:00Z");
const BLACKSMITH = "blacksmith-2vcpu-ubuntu-2404";
const DEPOT = "depot-ubuntu-24.04";
const DEPOT_LARGE = "depot-ubuntu-24.04-8core";
const depotAliases = () =>
	externalCandidates(
		JSON.stringify({
			integrations: [
				{
					id: "depot",
					provider: "depot",
					runsOn: [DEPOT, DEPOT_LARGE],
					maxConcurrency: 1,
					includedMinutesPerMonth: 2_000,
				},
			],
		}),
		[],
	);

const candidates = externalCandidates(
	config,
	JSON.parse(config).runnerRouting.externalPools,
);
const byProvider = (provider: string): ExternalCandidate => {
	const found = candidates.find((entry) => entry.provider === provider);
	assert.ok(found, provider);
	return found;
};

const ledgerText = (
	labels: Record<string, { minutes: number; lastPickupAtMs?: number }>,
	observedAtMs = NOW,
	month = utcMonth(NOW),
) =>
	JSON.stringify({
		v: 1,
		kind: PROVIDER_LEDGER_KIND,
		month,
		observedAtMs,
		labels,
	});

const job = (
	label: string,
	startedAt: string,
	completedAt?: string,
): JsonValue => ({
	labels: [label],
	runner_name: "runner-1",
	started_at: startedAt,
	completed_at: completedAt ?? null,
	status: completedAt ? "completed" : "in_progress",
});

describe("every enabled provider is routable or refused for a stated reason", () => {
	const integrations: {
		provider: string;
		enabled?: boolean;
		runsOn: string[];
	}[] = JSON.parse(config).integrations;

	it("keeps every integration enabled and offered as a candidate", () => {
		for (const integration of integrations) {
			assert.notEqual(integration.enabled, false, integration.provider);
			for (const label of integration.runsOn)
				assert.ok(
					candidates.some((entry) => entry.label === label),
					`${integration.provider} ${label} is never a routing candidate`,
				);
		}
	});

	it("gives every metered integration a ledger allowance unless it has no prepaid minutes", async () => {
		const ledger = providerLedgerObserver({
			now: () => NOW,
			readLedger: async () =>
				ledgerText({
					[BLACKSMITH]: { minutes: 0, lastPickupAtMs: NOW - 60_000 },
					[DEPOT]: { minutes: 0, lastPickupAtMs: NOW - 60_000 },
				}),
		});
		const verdicts = Object.fromEntries(
			await Promise.all(
				candidates.map(async (candidate) => [
					candidate.provider,
					await prepaidVerdict(candidate, {
						observe: ledger,
						now: () => NOW,
						publicRepository: true,
					}),
				]),
			),
		);
		assert.equal(verdicts.agent37?.eligible, true);
		assert.deepEqual(verdicts.arc, {
			eligible: true,
			minutesRemaining: undefined,
		});
		assert.equal(verdicts.blacksmith?.eligible, true);
		assert.equal(verdicts.depot?.eligible, true);
		assert.deepEqual(verdicts.jog, {
			eligible: false,
			why: "public-repository",
		});
		assert.deepEqual(verdicts.boat, {
			eligible: true,
			minutesRemaining: undefined,
		});
		assert.deepEqual(ledgerLabels(config), [BLACKSMITH, DEPOT]);
	});

	type PolicyProvider = Readonly<{
		id: string;
		kind: string;
		runsOn: string;
		enabled?: boolean;
		scaleSet?: unknown;
	}>;
	const policyProviders = Object.entries(
		JSON.parse(config).environments as Record<
			string,
			{ policy: { pool: { label: string }; providers: PolicyProvider[] } }
		>,
	).flatMap(([environment, { policy }]) =>
		policy.providers.map((provider) => ({
			id: `${environment}:${provider.id}`,
			poolLabel: policy.pool.label,
			provider,
		})),
	);
	const settings = routeSettings(readRunnerRouting(config));
	const directRunnerLabel = (provider: PolicyProvider) =>
		provider.kind === "github" ||
		provider.kind === "agent37" ||
		(provider.kind === "kubernetes" && provider.scaleSet !== undefined);
	const healthyOnDemandQueue = (
		label: string,
		extra: readonly JsonValue[] = [],
	) => {
		const jobs: JsonValue[] = [1, 2].map((index) => ({
			run_id: 40,
			status: "completed",
			conclusion: "success",
			labels: [label],
			runner_name: `${label}-runner-${index}`,
			created_at: new Date(NOW - 180_000).toISOString(),
			started_at: new Date(NOW - 175_000).toISOString(),
			completed_at: new Date(NOW - 60_000).toISOString(),
		}));
		return async (path: string): Promise<JsonValue> =>
			path.includes("/actions/runners")
				? { total_count: 0, runners: [] }
				: path.includes("/jobs")
					? { jobs: [...jobs, ...extra] }
					: {
							workflow_runs: [
								{
									id: 40,
									path: ".github/workflows/hobo-ci.yml",
									status: "in_progress",
									created_at: new Date(NOW - 180_000).toISOString(),
									updated_at: new Date(NOW - 60_000).toISOString(),
								},
							],
						};
	};

	it("counts a queued or running sibling against the label's shared concurrency limit", async () => {
		const aliases = depotAliases();
		const candidate = aliases.find((item) => item.label === DEPOT);
		assert.ok(candidate);
		const observePrepaid = providerLedgerObserver({
			readLedger: async () =>
				ledgerText({
					[DEPOT]: { minutes: 0, lastPickupAtMs: NOW - 60_000 },
					[DEPOT_LARGE]: { minutes: 5 },
				}),
			now: () => NOW,
		});
		const input = {
			repository: "Hobo-Labs/HoBo",
			ownRunId: 99,
			now: () => NOW,
			fleetLabel: undefined,
			candidates: [candidate],
			limits: settings.limits,
			publicRepository: true,
			admitOnDemand: true,
			authorizePrepaid: async (runner: string) => runner === DEPOT,
			observePrepaid,
		};
		const sibling = {
			run_id: 40,
			status: "in_progress",
			labels: [DEPOT_LARGE],
			runner_name: "depot-large",
			created_at: new Date(NOW - 120_000).toISOString(),
			started_at: new Date(NOW - 119_000).toISOString(),
		};
		assert.equal(
			(await selfHostedLadder({ ...input, read: healthyOnDemandQueue(DEPOT) }))
				?.runner,
			DEPOT,
		);
		for (const status of ["queued", "in_progress"]) {
			assert.equal(
				await selfHostedLadder({
					...input,
					read: healthyOnDemandQueue(DEPOT, [{ ...sibling, status }]),
				}),
				undefined,
			);
		}
	});

	it("keeps every policy provider enabled", () => {
		assert.deepEqual(
			policyProviders
				.filter(({ provider }) => provider.enabled !== true)
				.map(({ id }) => id),
			[],
		);
	});

	it("routes every enabled direct runner label from the route job", async () => {
		const direct = policyProviders.filter(({ provider }) =>
			directRunnerLabel(provider),
		);
		assert.ok(direct.some(({ id }) => id === "ci:hostinger-arc"));
		for (const { id, provider } of direct) {
			if (provider.kind === "github") {
				assert.equal(provider.runsOn, settings.labels.github, id);
				continue;
			}
			const candidate = candidates.find(
				(entry) => entry.label === provider.runsOn,
			);
			assert.ok(
				candidate,
				`${id} ${provider.runsOn} is never a routing candidate`,
			);
			const runners = new Set<string | undefined>();
			for (let ownRunId = 1; ownRunId <= 40; ownRunId += 1)
				runners.add(
					(
						await selfHostedLadder({
							read: healthyOnDemandQueue(candidate.label),
							repository: "Hobo-Labs/HoBo",
							ownRunId,
							now: () => NOW,
							fleetLabel: undefined,
							candidates: [candidate],
							limits: settings.limits,
							publicRepository: true,
							admitOnDemand: true,
							authorizePrepaid: async (runner) => runner === candidate.label,
						})
					)?.runner,
				);
			assert.ok(runners.has(provider.runsOn), id);
		}
	});

	it("reaches every relay-served provider through the route job's fleet label", () => {
		for (const { id, poolLabel, provider } of policyProviders)
			if (!directRunnerLabel(provider))
				assert.equal(poolLabel, settings.labels.fleet, id);
	});
});

describe("provider ledger", () => {
	it("reads a ledger and refuses another month or a malformed one", () => {
		assert.deepEqual(
			parseProviderLedger(ledgerText({ [DEPOT]: { minutes: 3 } })),
			{
				month: "2026-12",
				observedAtMs: NOW,
				labels: { [DEPOT]: { minutes: 3 } },
			},
		);
		assert.equal(parseProviderLedger("not json"), undefined);
		assert.equal(
			parseProviderLedger(ledgerText({ [DEPOT]: { minutes: -1 } })),
			undefined,
		);
		assert.throws(() =>
			ledgerObservation(
				byProvider("depot"),
				{ month: "2026-11", observedAtMs: NOW, labels: {} },
				NOW,
			),
		);
	});

	it("refuses a ledger older than three hours, reserves more the older it is, and probes only labels with minutes left", () => {
		const depot = byProvider("depot");
		const ledger = (observedAtMs: number, minutes: number) => ({
			month: "2026-12",
			observedAtMs,
			labels: { [DEPOT]: { minutes }, [BLACKSMITH]: { minutes: 0 } },
		});
		assert.throws(() =>
			ledgerObservation(depot, ledger(NOW - 181 * 60_000, 0), NOW),
		);
		assert.equal(
			ledgerObservation(depot, ledger(NOW - 150 * 60_000, 0), NOW)
				.minutesRemaining,
			2000 - 4 * 2 * LEDGER_RESERVE_MINUTES_PER_SLOT,
		);
		assert.equal(
			ledgerObservation(depot, ledger(NOW - 180 * 60_000, 800), NOW)
				.minutesRemaining,
			2000 - 800 - 4 * 288,
		);
		assert.equal(
			ledgerObservation(depot, ledger(NOW - 180 * 60_000, 1000), NOW)
				.minutesRemaining,
			0,
		);
		assert.equal(
			ledgerObservation(depot, ledger(NOW - 70 * 60_000, 0), NOW)
				.minutesRemaining,
			2000 - 4 * LEDGER_RESERVE_MINUTES_PER_SLOT,
		);
		const message = (minutes: number, observedAtMs = NOW) =>
			JSON.stringify({
				v: 1,
				kind: PROVIDER_LEDGER_KIND,
				...ledger(observedAtMs, minutes),
			});
		assert.deepEqual(probeLabels(config, message(0), NOW), [BLACKSMITH, DEPOT]);
		assert.deepEqual(probeLabels(config, message(1999), NOW), [BLACKSMITH]);
		assert.deepEqual(probeLabels(config, message(0, 0), NOW), []);
	});

	it("reopens a run behind the cursor that is running again", async () => {
		const read = async (path: string): Promise<JsonValue> => {
			if (path.includes("status=in_progress"))
				return {
					workflow_runs: [
						{
							id: 5,
							created_at: "2026-12-15T08:00:00Z",
							status: "in_progress",
						},
					],
				};
			if (path.includes("runs/5/jobs"))
				return {
					jobs: [
						job(DEPOT, "2026-12-15T08:00:00Z", "2026-12-15T08:05:00Z"),
						job(DEPOT, "2026-12-15T11:55:00Z"),
					],
				};
			return { total_count: 0, workflow_runs: [], jobs: [] };
		};
		const previous = JSON.stringify({
			v: 1,
			kind: PROVIDER_LEDGER_KIND,
			month: "2026-12",
			observedAtMs: NOW - 600_000,
			labels: {},
			cursor: {
				createdAtMs: Date.parse("2026-12-15T09:00:00Z"),
				runId: 9,
				openRunIds: [],
				settled: { [DEPOT]: 5 },
				lastPickupAtMs: {},
			},
		});
		const scan = await scanProviderLedger({
			read,
			repository: "o/r",
			labels: [DEPOT],
			previous,
			nowMs: NOW,
		});
		assert.deepEqual(scan.state.openRunIds, [5]);
		assert.equal(scan.minutes[DEPOT], 5 + 5 + 5);
	});

	it("refuses a label the ledger has not counted", () => {
		assert.throws(() =>
			ledgerObservation(
				byProvider("depot"),
				{ month: "2026-12", observedAtMs: NOW, labels: {} },
				NOW,
			),
		);
	});

	it("subtracts used minutes and a reserve per concurrent slot", () => {
		const depot = byProvider("depot");
		const observation = ledgerObservation(
			depot,
			{
				month: "2026-12",
				observedAtMs: NOW,
				labels: { [DEPOT]: { minutes: 500 } },
			},
			NOW,
		);
		assert.equal(
			observation.minutesRemaining,
			2000 - 500 - 4 * LEDGER_RESERVE_MINUTES_PER_SLOT,
		);
		assert.equal(
			ledgerObservation(
				depot,
				{
					month: "2026-12",
					observedAtMs: NOW,
					labels: { [DEPOT]: { minutes: 1999 } },
				},
				NOW,
			).minutesRemaining,
			0,
		);
	});

	it("subtracts all sibling labels from one included-minute balance", async () => {
		const aliases = depotAliases();
		const candidate = aliases.find((item) => item.label === DEPOT);
		assert.ok(candidate);
		assert.deepEqual(candidate.sharedLabels, [DEPOT, DEPOT_LARGE]);
		const common = {
			month: utcMonth(NOW),
			observedAtMs: NOW,
		};
		const labels = {
			[DEPOT]: { minutes: 700, lastPickupAtMs: NOW - 60_000 },
			[DEPOT_LARGE]: { minutes: 1_000 },
		};
		assert.deepEqual(ledgerObservation(candidate, { ...common, labels }, NOW), {
			minutesRemaining: 300 - LEDGER_RESERVE_MINUTES_PER_SLOT,
			observedAtMs: NOW,
			lastPickupAtMs: NOW - 60_000,
		});
		assert.throws(
			() =>
				ledgerObservation(
					candidate,
					{ ...common, labels: { [DEPOT]: labels[DEPOT] } },
					NOW,
				),
			/depot-ubuntu-24.04-8core/u,
		);
		const exhausted = providerLedgerObserver({
			readLedger: async () =>
				ledgerText({
					[DEPOT]: { minutes: 700 },
					[DEPOT_LARGE]: { minutes: 1_200 },
				}),
			now: () => NOW,
		});
		for (const alias of aliases) {
			assert.deepEqual(
				await prepaidVerdict(alias, {
					observe: exhausted,
					now: () => NOW,
					publicRepository: true,
				}),
				{ eligible: false, why: "exhausted" },
			);
		}
	});

	it("counts whole minutes on exactly one label", () => {
		assert.equal(
			jobMinutes(
				job(DEPOT, "2026-12-15T10:00:00Z", "2026-12-15T10:02:01Z"),
				DEPOT,
				NOW,
			),
			3,
		);
		assert.equal(jobMinutes(job(DEPOT, "2026-12-15T11:59:30Z"), DEPOT, NOW), 1);
		assert.equal(
			jobMinutes(
				job(BLACKSMITH, "2026-12-15T10:00:00Z", "2026-12-15T10:01:00Z"),
				DEPOT,
				NOW,
			),
			undefined,
		);
	});

	it("counts each run once, keeps open runs open, and lists runs in hour windows", async () => {
		const run = (id: number, createdAt: string, status: string) => ({
			id,
			created_at: createdAt,
			status,
		});
		const listed = [
			run(9, "2026-12-15T09:00:00Z", "completed"),
			run(10, "2026-12-15T10:00:00Z", "completed"),
			run(11, "2026-12-15T11:40:00Z", "in_progress"),
			run(12, "2026-12-15T11:45:00Z", "completed"),
		];
		const jobsOf = {
			"9": [job(DEPOT, "2026-12-15T09:00:00Z", "2026-12-15T09:05:00Z")],
			"10": [job(DEPOT, "2026-12-15T10:00:00Z", "2026-12-15T10:10:00Z")],
			"11": [job(DEPOT, "2026-12-15T11:50:00Z")],
			"12": [job(BLACKSMITH, "2026-12-15T11:46:00Z", "2026-12-15T11:50:00Z")],
		} satisfies Record<string, JsonValue>;
		const asked: string[] = [];
		const read = async (path: string): Promise<JsonValue> => {
			asked.push(path);
			const range = /created=([^&]+)/u.exec(path)?.[1];
			if (range !== undefined) {
				const [from = "", to = ""] = decodeURIComponent(range).split("..");
				const inside = listed.filter(
					(entry) =>
						Date.parse(entry.created_at) >= Date.parse(from) &&
						Date.parse(entry.created_at) <= Date.parse(to),
				);
				return { total_count: inside.length, workflow_runs: inside };
			}
			const id = /runs\/(\d+)\/jobs/u.exec(path)?.[1];
			if (id !== undefined)
				return {
					jobs: Object.entries(jobsOf).find(([key]) => key === id)?.[1] ?? [],
				};
			const detail = /runs\/(\d+)$/u.exec(path)?.[1];
			return { id: Number(detail), status: "completed" };
		};
		const previous = JSON.stringify({
			v: 1,
			kind: PROVIDER_LEDGER_KIND,
			month: "2026-12",
			observedAtMs: NOW - 3_600_000,
			labels: {},
			cursor: {
				createdAtMs: Date.parse("2026-12-15T08:30:00Z"),
				runId: 8,
				openRunIds: [],
				settled: { [DEPOT]: 7 },
				lastPickupAtMs: {},
			},
		});
		const scan = await scanProviderLedger({
			read,
			repository: "o/r",
			labels: [BLACKSMITH, DEPOT],
			previous,
			nowMs: NOW,
		});
		assert.equal(scan.complete, true);
		assert.equal(scan.state.cursorRunId, 12);
		assert.deepEqual(scan.state.openRunIds, [11]);
		assert.deepEqual(scan.state.settled, { [DEPOT]: 22, [BLACKSMITH]: 4 });
		assert.deepEqual(scan.minutes, { [BLACKSMITH]: 4, [DEPOT]: 32 });
		assert.ok(
			asked
				.filter((path) => path.includes("created="))
				.every((path) => !path.includes("%3E%3D")),
		);
		assert.deepEqual(
			parseProviderLedger(ledgerMessage(scan, NOW))?.labels[DEPOT],
			{ minutes: 32, lastPickupAtMs: Date.parse("2026-12-15T11:50:00Z") },
		);
		const next = await scanProviderLedger({
			read,
			repository: "o/r",
			labels: [BLACKSMITH, DEPOT],
			previous: ledgerMessage(scan, NOW),
			nowMs: NOW + 600_000,
		});
		assert.deepEqual(next.state.openRunIds, []);
		assert.deepEqual(next.state.settled, { [DEPOT]: 42, [BLACKSMITH]: 4 });
		assert.equal(next.state.cursorRunId, 12);
		assert.equal(
			ledgerState(previous, Date.parse("2027-01-01T00:30:00Z")).cursorRunId,
			0,
		);
		const partial = await scanProviderLedger({
			read,
			repository: "o/r",
			labels: [DEPOT],
			previous,
			nowMs: NOW,
			maxRuns: 2,
		});
		assert.equal(partial.complete, false);
		assert.equal(
			JSON.parse(ledgerMessage(partial, NOW)).observedAtMs,
			Date.parse("2026-12-15T10:00:00Z"),
		);
		const crowded = await scanProviderLedger({
			read: async (path) =>
				path.includes("created=")
					? { total_count: 1001, workflow_runs: [] }
					: { jobs: [] },
			repository: "o/r",
			labels: [DEPOT],
			previous,
			nowMs: NOW,
		});
		assert.equal(crowded.complete, false);
	});
});

describe("on-demand provider capacity", () => {
	const depot = byProvider("depot");
	const runnersPage = { total_count: 0, runners: [] };
	const runsPage = (runs: JsonValue[]) => ({ workflow_runs: runs });

	const depotJobs: JsonValue[] = [1, 2].map((index) => ({
		run_id: 40,
		status: "completed",
		conclusion: "success",
		labels: [DEPOT],
		runner_name: `depot-runner-${index}`,
		created_at: new Date(NOW - 180_000).toISOString(),
		started_at: new Date(NOW - 175_000).toISOString(),
		completed_at: new Date(NOW - 60_000).toISOString(),
	}));
	const depotRuns = runsPage([
		{
			id: 40,
			path: ".github/workflows/hobo-ci.yml",
			status: "in_progress",
			created_at: new Date(NOW - 180_000).toISOString(),
			updated_at: new Date(NOW - 60_000).toISOString(),
		},
	]);
	const ladder = (
		observe: Parameters<typeof prepaidVerdict>[1]["observe"],
		jobs: readonly JsonValue[] = [],
	) =>
		selfHostedLadder({
			read: async (path) =>
				path.includes("/runners")
					? runnersPage
					: path.includes("/jobs")
						? { jobs }
						: jobs.length === 0
							? runsPage([])
							: depotRuns,
			repository: "o/r",
			ownRunId: 99,
			now: () => NOW,
			fleetLabel: undefined,
			candidates: [depot],
			limits: { maxWaitSeconds: 120, maxQueued: 4 },
			publicRepository: true,
			observePrepaid: observe,
			admitOnDemand: true,
			authorizePrepaid: async (runner) => runner === DEPOT,
		});

	it("routes to an on-demand provider with included minutes and a recent pickup", async () => {
		const decision = await ladder(
			providerLedgerObserver({
				now: () => NOW,
				readLedger: async () =>
					ledgerText({
						[DEPOT]: { minutes: 10, lastPickupAtMs: NOW - 3_600_000 },
					}),
			}),
			depotJobs,
		);
		assert.equal(decision?.runner, DEPOT);
		assert.equal(decision?.tier, "external");
	});

	it("caps a label seen taking jobs by its free slots", async () => {
		const busy = Array.from({ length: 4 }, (_, index) => ({
			run_id: 7,
			labels: [DEPOT],
			runner_name: `r${index}`,
			created_at: new Date(NOW - 120_000).toISOString(),
			started_at: new Date(NOW - 60_000).toISOString(),
			completed_at: null,
			status: "in_progress",
		}));
		const decision = await selfHostedLadder({
			read: async (path) =>
				path.includes("/runners")
					? runnersPage
					: path.includes("/jobs")
						? { jobs: busy }
						: runsPage([
								{
									id: 7,
									status: "in_progress",
									created_at: new Date(NOW - 120_000).toISOString(),
								},
							]),
			repository: "o/r",
			ownRunId: 99,
			now: () => NOW,
			fleetLabel: undefined,
			candidates: [depot],
			limits: { maxWaitSeconds: 120, maxQueued: 4 },
			publicRepository: true,
			observePrepaid: providerLedgerObserver({
				now: () => NOW,
				readLedger: async () =>
					ledgerText({
						[DEPOT]: { minutes: 10, lastPickupAtMs: NOW - 60_000 },
					}),
			}),
			admitOnDemand: true,
		});
		assert.equal(decision, undefined);
	});

	it("refuses one no runner has picked a job up on, or with no ledger", async () => {
		assert.equal(
			await ladder(
				providerLedgerObserver({
					now: () => NOW,
					readLedger: async () => ledgerText({ [DEPOT]: { minutes: 10 } }),
				}),
			),
			undefined,
		);
		assert.equal(
			await ladder(
				providerLedgerObserver({
					now: () => NOW,
					readLedger: async () => undefined,
				}),
			),
			undefined,
		);
		assert.equal(await ladder(undefined), undefined);
	});
});

describe("GitHub reads for the provider ledger", () => {
	const answer = (status: number, body = "{}", headers = {}) =>
		new Response(status === 204 ? null : body, { status, headers });
	const reader = (answers: (Response | Error)[]) => {
		const waits: number[] = [];
		const asked: string[] = [];
		const read = githubReader({
			apiUrl: "https://api.test",
			headers: {},
			fetch: (async (url: string) => {
				asked.push(url);
				const next = answers.shift();
				if (next instanceof Error) throw next;
				return next ?? answer(500);
			}) as typeof fetch,
			sleep: async (ms) => {
				waits.push(ms);
			},
			now: () => NOW,
		});
		return { read, waits, asked };
	};

	it("stops before a read once fewer requests are left than the reserve kept for routing", async () => {
		const { read, asked } = reader([
			answer(200, '{"n":1}', { "x-ratelimit-remaining": "301" }),
			answer(200, '{"n":2}', { "x-ratelimit-remaining": "299" }),
			answer(200, '{"n":3}'),
		]);
		assert.deepEqual(await read("/a"), { n: 1 });
		assert.deepEqual(await read("/b"), { n: 2 });
		await assert.rejects(read("/c"), RateReserveReached);
		assert.equal(asked.length, 2);
		assert.equal(RATE_RESERVE, 300);
	});

	it("pauses the scan without failing it when the reserve is reached", async () => {
		const scan = await scanProviderLedger({
			read: async () => {
				throw new RateReserveReached("299 left");
			},
			repository: "o/r",
			labels: [DEPOT],
			previous: undefined,
			nowMs: NOW,
		});
		assert.equal(scan.complete, false);
		assert.equal(scan.interrupted, undefined);
		assert.equal(scan.paused, "299 left");
	});

	it("retries 5xx, 429 and network failures with backoff, then answers", async () => {
		const { read, waits, asked } = reader([
			answer(502),
			new TypeError("fetch failed"),
			answer(429, "{}", { "retry-after": "7" }),
			answer(503),
			answer(200, '{"ok":true}'),
		]);
		assert.deepEqual(await read("/x"), { ok: true });
		assert.equal(asked.length, 5);
		assert.deepEqual(waits, [1000, 2000, 7000, 8000]);
	});

	it("releases the body of a refused response before retrying", async () => {
		let cancelled = false;
		const refused = new Response(
			new ReadableStream({
				cancel() {
					cancelled = true;
				},
			}),
			{ status: 502 },
		);
		const { read } = reader([refused, answer(200, '{"ok":true}')]);
		assert.deepEqual(await read("/x"), { ok: true });
		assert.equal(cancelled, true);
	});

	it("retries a 200 response whose body stream errors", async () => {
		const { read, waits, asked } = reader([
			new Response(
				new ReadableStream({
					start(c) {
						c.error(new TypeError("body failed"));
					},
				}),
				{ status: 200 },
			),
			answer(200, '{"ok":true}'),
		]);
		assert.deepEqual(await read("/x"), { ok: true });
		assert.equal(asked.length, 2);
		assert.deepEqual(waits, [1000]);
	});

	it("fails once the attempts run out, naming the last failure", async () => {
		const { read, waits } = reader([]);
		await assert.rejects(
			read("/x"),
			/GitHub answered 500 after 5 attempts on \/x/u,
		);
		assert.equal(waits.length, 4);
	});

	it("does not retry a client error", async () => {
		const { read, asked } = reader([answer(404)]);
		await assert.rejects(read("/x"), /^Error: GitHub answered 404$/u);
		assert.equal(asked.length, 1);
		const forbidden = reader([answer(403)]);
		await assert.rejects(forbidden.read("/x"), /^Error: GitHub answered 403$/u);
		assert.equal(forbidden.asked.length, 1);
	});

	it("retries a 403 that carries Retry-After", async () => {
		const { read, waits } = reader([
			answer(403, "{}", { "retry-after": "2" }),
			answer(200, "[]"),
		]);
		assert.deepEqual(await read("/x"), []);
		assert.deepEqual(waits, [2000]);
	});

	it("keeps the runs it settled when a later read fails", async () => {
		const listed = [5, 6].map((id) => ({
			id,
			status: "completed",
			created_at: `2026-12-15T11:0${id}:00Z`,
		}));
		const scan = await scanProviderLedger({
			read: async (path) => {
				if (path.includes("/runs/6/jobs"))
					throw new Error("GitHub answered 403");
				if (path.includes("/jobs"))
					return {
						jobs: [job(DEPOT, "2026-12-15T11:05:00Z", "2026-12-15T11:08:00Z")],
					};
				if (path.includes("created="))
					return path.includes(
						encodeURIComponent("2026-12-15T11:00:00.000Z.."),
					) && path.endsWith("page=1")
						? { total_count: 2, workflow_runs: listed }
						: { total_count: 0, workflow_runs: [] };
				return { workflow_runs: [] };
			},
			repository: "o/r",
			labels: [DEPOT],
			previous: undefined,
			nowMs: NOW,
		});
		assert.equal(scan.complete, false);
		assert.equal(scan.interrupted, "GitHub answered 403");
		assert.equal(scan.state.cursorRunId, 5);
		assert.deepEqual(scan.state.settled, { [DEPOT]: 3 });
		assert.equal(
			JSON.parse(ledgerMessage(scan, NOW)).observedAtMs,
			Date.parse("2026-12-15T11:05:00Z"),
		);
	});

	it("keeps unreconciled open runs when reading one of them keeps failing", async () => {
		const previous = JSON.stringify({
			v: 1,
			kind: PROVIDER_LEDGER_KIND,
			month: "2026-12",
			observedAtMs: NOW - 600_000,
			labels: {},
			cursor: {
				createdAtMs: Date.parse("2026-12-15T09:00:00Z"),
				runId: 9,
				openRunIds: [7, 8],
				settled: { [DEPOT]: 5 },
				lastPickupAtMs: {},
			},
		});
		const scan = await scanProviderLedger({
			read: async (path) => {
				if (path.endsWith("/runs/7")) throw new Error("GitHub answered 502");
				return { total_count: 0, workflow_runs: [], jobs: [] };
			},
			repository: "o/r",
			labels: [DEPOT],
			previous,
			nowMs: NOW,
		});
		assert.equal(scan.complete, false);
		assert.equal(scan.interrupted, "GitHub answered 502");
		assert.deepEqual(scan.state.openRunIds, [7, 8]);
		assert.equal(scan.state.cursorRunId, 9);
		assert.equal(JSON.parse(ledgerMessage(scan, NOW)).observedAtMs, 0);
	});

	it("keeps a newly discovered open run when settling it keeps failing", async () => {
		const previous = JSON.stringify({
			v: 1,
			kind: PROVIDER_LEDGER_KIND,
			month: "2026-12",
			observedAtMs: NOW - 600_000,
			labels: {},
			cursor: {
				createdAtMs: Date.parse("2026-12-15T09:00:00Z"),
				runId: 9,
				openRunIds: [],
				settled: { [DEPOT]: 5 },
				lastPickupAtMs: {},
			},
		});
		const scan = await scanProviderLedger({
			read: async (path) => {
				if (path.includes("status=in_progress"))
					return {
						workflow_runs: [
							{
								id: 12,
								status: "in_progress",
								created_at: "2026-12-15T08:00:00Z",
							},
						],
					};
				if (path.includes("/runs/12/jobs"))
					throw new Error("GitHub answered 502");
				if (path.includes("created="))
					return { total_count: 0, workflow_runs: [] };
				return { workflow_runs: [], jobs: [] };
			},
			repository: "o/r",
			labels: [DEPOT],
			previous,
			nowMs: NOW,
		});
		assert.equal(scan.complete, false);
		assert.equal(scan.interrupted, "GitHub answered 502");
		assert.deepEqual(scan.state.openRunIds, [12]);
		assert.equal(scan.state.cursorRunId, 9);
		assert.equal(JSON.parse(ledgerMessage(scan, NOW)).observedAtMs, 0);
	});

	it("honors Retry-After within the delay cap", () => {
		assert.equal(retryDelayMs(1, "3", NOW), 3000);
		assert.equal(retryDelayMs(3, "1", NOW), 4000);
		assert.equal(retryDelayMs(1, "600", NOW), READ_MAX_DELAY_MS);
		assert.equal(
			retryDelayMs(1, new Date(NOW + 5000).toUTCString(), NOW),
			5000,
		);
		assert.equal(retryDelayMs(1, "soon", NOW), 1000);
		assert.equal(retryDelayMs(9, undefined, NOW), READ_MAX_DELAY_MS);
	});

	it("pages a run's jobs in smaller pages", async () => {
		const asked: string[] = [];
		const full = Array.from({ length: JOB_PAGE_SIZE }, () =>
			job(DEPOT, "2026-12-15T11:00:00Z", "2026-12-15T11:01:00Z"),
		);
		await scanProviderLedger({
			read: async (path) => {
				asked.push(path);
				if (path.includes("/jobs"))
					return { jobs: path.endsWith("page=1") ? full : [] };
				if (path.includes("created="))
					return path.includes(
						encodeURIComponent("2026-12-15T11:00:00.000Z.."),
					) && path.endsWith("page=1")
						? {
								total_count: 1,
								workflow_runs: [
									{
										id: 5,
										status: "completed",
										created_at: "2026-12-15T11:00:00Z",
									},
								],
							}
						: { total_count: 1, workflow_runs: [] };
				return { workflow_runs: [] };
			},
			repository: "o/r",
			labels: [DEPOT],
			previous: undefined,
			nowMs: NOW,
		});
		const jobPages = asked.filter((path) => path.includes("/jobs"));
		assert.deepEqual(
			jobPages.map((path) => /per_page=(\d+)&page=(\d+)/u.exec(path)?.slice(1)),
			[
				[String(JOB_PAGE_SIZE), "1"],
				[String(JOB_PAGE_SIZE), "2"],
			],
		);
	});
});

describe("which runs the provider ledger reads", () => {
	const root = new URL("../../", import.meta.url);
	const workflows = readdirSync(new URL(WORKFLOWS_DIR, root))
		.filter((name) => /\.ya?ml$/u.test(name))
		.map((name) => {
			const path = `${WORKFLOWS_DIR}/${name}`;
			return { path, text: readFileSync(new URL(path, root), "utf8") };
		});
	const unrouted = unroutedWorkflows(workflows, ledgerLabels(config));

	it("reads every workflow that routes runners or names a metered label, and skips the rest", () => {
		for (const path of [
			".github/workflows/hobo-ci.yml",
			".github/workflows/release-hobo.yml",
			".github/workflows/actions-lock.yml",
			".github/workflows/pricing-ci.yml",
		])
			assert.equal(unrouted.has(path), false, path);
		assert.equal(unrouted.has(".github/workflows/app-credentials.yml"), true);
		assert.equal(unrouted.has(".github/workflows/hosting-evidence.yml"), false);
		assert.ok(unrouted.size > 0);
	});

	it("counts bare and provider-selecting relays while skipping GitHub-only workflows", () => {
		const relay = (id: string, inputs = "") =>
			`  ${id}:\n    uses: relayrunner/actions/.github/workflows/relay.yml@${"a".repeat(40)}\n${inputs}`;
		const github = relay(
			"relay-hosted",
			"    with:\n      github: ubuntu-latest\n",
		);
		const bare = relay("relay-default");
		const linux = relay("relay-linux", "    with:\n      os: linux\n");
		assert.deepEqual(
			unroutedWorkflows(
				[
					{ path: "github-only", text: `jobs:\n${github}` },
					{ path: "bare-and-github", text: `jobs:\n${bare}${github}` },
					{ path: "linux-relay", text: `jobs:\n${linux}` },
				],
				[],
			),
			new Set(["github-only"]),
		);
	});

	it("advances past skipped runs without reading their jobs or spending the run budget", async () => {
		const listed = [
			{ id: 5, path: ".github/workflows/lock.yml", minute: "01" },
			{ id: 6, path: ".github/workflows/ci.yml", minute: "02" },
			{ id: 7, path: ".github/workflows/lock.yml", minute: "03" },
			{ id: 8, path: undefined, minute: "04" },
			{ id: 9, path: ".github/workflows/lock.yml", minute: "05" },
		].map(({ id, path, minute }) => ({
			id,
			status: "completed",
			created_at: `2026-12-15T11:${minute}:00Z`,
			path: path ?? null,
		}));
		const asked: string[] = [];
		const read = async (path: string): Promise<JsonValue> => {
			asked.push(path);
			if (path.includes("/jobs"))
				return {
					jobs: [job(DEPOT, "2026-12-15T11:05:00Z", "2026-12-15T11:08:00Z")],
				};
			if (path.includes("created="))
				return path.includes(encodeURIComponent("2026-12-15T11:00:00.000Z.."))
					? { total_count: listed.length, workflow_runs: listed }
					: { total_count: 0, workflow_runs: [] };
			return {
				workflow_runs: [
					{
						id: 4,
						status: "in_progress",
						created_at: "2026-12-15T10:00:00Z",
						path: ".github/workflows/lock.yml",
					},
				],
			};
		};
		const scan = await scanProviderLedger({
			read,
			repository: "o/r",
			labels: [DEPOT],
			previous: undefined,
			nowMs: NOW,
			maxRuns: 2,
			unrouted: new Set([".github/workflows/lock.yml"]),
		});
		assert.deepEqual(
			asked
				.filter((path) => path.includes("/jobs"))
				.map((path) => /runs\/(\d+)\/jobs/u.exec(path)?.[1]),
			["6", "8"],
		);
		assert.equal(scan.complete, true);
		assert.equal(scan.state.cursorRunId, 9);
		assert.deepEqual(scan.state.openRunIds, []);
		assert.deepEqual(scan.state.settled, { [DEPOT]: 6 });
	});
});

describe("catching the provider ledger up", () => {
	const previous = (createdAt: string) =>
		JSON.stringify({
			v: 1,
			kind: PROVIDER_LEDGER_KIND,
			month: "2026-12",
			observedAtMs: 0,
			labels: {},
			cursor: {
				createdAtMs: Date.parse(createdAt),
				runId: 1,
				openRunIds: [],
				settled: { [DEPOT]: 40 },
				lastPickupAtMs: {},
			},
		});
	const runs = Array.from({ length: 20 }, (_, index) => ({
		id: 100 + index,
		status: "completed",
		created_at: new Date(
			Date.parse("2026-12-15T11:00:00Z") + index * 60_000,
		).toISOString(),
	}));
	const reader = (fail?: number) => {
		let inFlight = 0;
		let most = 0;
		const read = async (path: string): Promise<JsonValue> => {
			if (path.includes("created="))
				return path.includes(encodeURIComponent("2026-12-15T11:00:00.000Z.."))
					? { total_count: runs.length, workflow_runs: runs }
					: { total_count: 0, workflow_runs: [] };
			const id = Number(/runs\/(\d+)\/jobs/u.exec(path)?.[1]);
			if (Number.isNaN(id)) return { workflow_runs: [] };
			inFlight += 1;
			most = Math.max(most, inFlight);
			await new Promise((done) => setTimeout(done, (130 - id) % 7));
			inFlight -= 1;
			if (id === fail) throw new Error("GitHub answered 502");
			return {
				jobs: [job(DEPOT, "2026-12-15T11:00:00Z", "2026-12-15T11:02:00Z")],
			};
		};
		return { read, most: () => most };
	};

	it("reads a run's jobs a few at a time and counts every run once", async () => {
		const { read, most } = reader();
		const scan = await scanProviderLedger({
			read,
			repository: "o/r",
			labels: [DEPOT],
			previous: previous("2026-12-15T10:00:00Z"),
			nowMs: NOW,
			parallelism: 4,
		});
		assert.equal(scan.complete, true);
		assert.equal(most(), 4);
		assert.equal(scan.state.cursorRunId, 119);
		assert.deepEqual(scan.state.settled, { [DEPOT]: 80 });
		assert.equal(JSON.parse(ledgerMessage(scan, NOW)).observedAtMs, NOW);
	});

	it("advances the cursor only past the runs before a failed read", async () => {
		const { read } = reader(106);
		const scan = await scanProviderLedger({
			read,
			repository: "o/r",
			labels: [DEPOT],
			previous: previous("2026-12-15T10:00:00Z"),
			nowMs: NOW,
			parallelism: 4,
		});
		assert.equal(scan.interrupted, "GitHub answered 502");
		assert.equal(scan.state.cursorRunId, 105);
		assert.deepEqual(scan.state.settled, { [DEPOT]: 52 });
		assert.equal(
			JSON.parse(ledgerMessage(scan, NOW)).observedAtMs,
			Date.parse("2026-12-15T11:05:00Z"),
		);
	});

	it("stops once its time is up and publishes what it counted as of its cursor", async () => {
		const { read } = reader();
		let ticks = 0;
		const scan = await scanProviderLedger({
			read,
			repository: "o/r",
			labels: [DEPOT],
			previous: previous("2026-12-15T10:00:00Z"),
			nowMs: NOW,
			parallelism: 4,
			clock: () => NOW + 60_000 * ticks++,
			stopAtMs: NOW + 120_000,
		});
		assert.equal(scan.complete, false);
		assert.equal(scan.interrupted, undefined);
		assert.equal(scan.state.cursorRunId, 107);
		const message = ledgerMessage(scan, NOW);
		const ledger = parseProviderLedger(message);
		assert.equal(ledger?.observedAtMs, Date.parse("2026-12-15T11:07:00Z"));
		assert.equal(ledger?.labels[DEPOT]?.minutes, 56);
	});

	it("lets routing spend a partial ledger only while its cursor is as recent as a complete scan must be, with the same age-scaled reserve", () => {
		const depot = byProvider("depot");
		assert.ok(depot.includedMinutesPerMonth !== undefined);
		const partial = (cursorAt: number) => ({
			month: "2026-12",
			observedAtMs: cursorAt,
			labels: { [DEPOT]: { minutes: 100 } },
		});
		const recent = ledgerObservation(depot, partial(NOW - 30 * 60_000), NOW);
		assert.equal(recent.observedAtMs, NOW - 30 * 60_000);
		assert.ok(recent.minutesRemaining > 0);
		assert.throws(() =>
			ledgerObservation(depot, partial(NOW - 181 * 60_000), NOW),
		);
	});

	it("publishes no observation while reruns behind the cursor are unread", async () => {
		const scan = await scanProviderLedger({
			read: async (path) => {
				if (path.includes("status=queued"))
					throw new Error("GitHub answered 502");
				return { total_count: 0, workflow_runs: [], jobs: [] };
			},
			repository: "o/r",
			labels: [DEPOT],
			previous: previous("2026-12-15T11:50:00Z"),
			nowMs: NOW,
		});
		assert.equal(scan.complete, false);
		assert.equal(JSON.parse(ledgerMessage(scan, NOW)).observedAtMs, 0);
	});
});

describe("saving the provider ledger", () => {
	const save = async (
		interrupted: string | undefined,
		write: (message: string) => Promise<void>,
	) => {
		const lines: string[] = [];
		const result = await saveLedger({
			interrupted,
			message: "ledger",
			write,
			log: (line) => lines.push(line),
		});
		return { ...result, lines };
	};

	it("says progress was not saved, and fails, when the write is refused", async () => {
		const saved = await save("GitHub answered 403", async () => {
			throw new Error("POST /git/trees answered 403");
		});
		assert.equal(saved.ok, false);
		assert.equal(saved.written, false);
		assert.deepEqual(saved.lines, [
			"::warning title=Provider ledger::Progress was not saved: POST /git/trees answered 403; the scan had also stopped early: GitHub answered 403",
		]);
		assert.ok(saved.lines.every((line) => !line.includes("kept its progress")));
	});

	it("says it kept its progress, and fails, only after an interrupted scan was written", async () => {
		const written: string[] = [];
		const saved = await save("GitHub answered 502", async (message) => {
			written.push(message);
		});
		assert.deepEqual(written, ["ledger"]);
		assert.equal(saved.ok, false);
		assert.equal(saved.written, true);
		assert.deepEqual(saved.lines, [
			"ledger",
			"::warning title=Provider ledger::Scan stopped early and kept its progress: GitHub answered 502",
		]);
	});

	it("succeeds quietly when a complete scan is written", async () => {
		const saved = await save(undefined, async () => {});
		assert.deepEqual(saved, { ok: true, written: true, lines: ["ledger"] });
	});
});
