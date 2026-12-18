import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { create } from "@bufbuild/protobuf";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import * as fc from "fast-check";
import { githubCiProviders as oracleProviders } from "../../../providers/ci/runner-catalog/src/provider-contracts.js";
import {
	AccountSchema,
	JobSchema,
	type Lease,
	OfferSchema,
} from "../src/_generated/ci_pb.js";
import { parseConfiguration } from "../src/config.js";
import { ciLeasePolicyMeasurements, LeaseStore } from "../src/store.js";

const now = "2026-10-26T12:00:00Z";
const law = "CI host budget conservation";
const clock = (ms: number) => new Date(Date.parse(now) + ms).toISOString();
function quarterMinutes(max: number) {
	return fc.constantFrom(
		0,
		...Array.from({ length: max * 4 }, (_, index) => (index + 1) / 4),
	);
}
const history = fc.record({
	accountCap: fc.integer({ min: 0, max: 28 }),
	providerCap: fc.integer({ min: 0, max: 28 }),
	accountSpent: fc.integer({ min: 0, max: 4 }),
	providerSpent: fc.integer({ min: 0, max: 4 }),
	free: quarterMinutes(8),
	rate: fc.integer({ min: 0, max: 5 }),
	slots: fc.integer({ min: 1, max: 3 }),
	billed: quarterMinutes(6),
	validMinutes: fc.integer({ min: 2, max: 10 }),
	reportDelayMinutes: fc.integer({ min: 0, max: 2 }),
});
type History = typeof history extends fc.Arbitrary<infer H> ? H : never;

function row(lease: Lease) {
	return {
		job: lease.jobId,
		workflowRun: lease.originalRunId,
		runAttempt: lease.runAttempt,
		jobName: lease.jobName,
		repository: [lease.repository, lease.repositoryId, lease.installationId],
		runnerBound: !!lease.id && lease.runnerName === `hobo-${lease.id}`,
		memoryClass: lease.memoryClass,
		memoryMb: lease.memoryMb,
		payer: [lease.provider, lease.providerAccountId],
		offer: lease.offerId,
		rate: lease.priceMicrosPerMinute,
		creditExpiry: lease.freeValidUntil,
		attempt: lease.budgetAdmissionAttempt,
		createdAt: lease.createdAt,
		state: lease.state,
		host: lease.hostRunId,
		settled: lease.settledAt,
		completed: lease.usageCompletedAt,
		provenance: lease.usageProvenance,
		heldMinutes: lease.reservedMinutes,
		heldFree: lease.reservedFreeMinutes,
		heldCost: lease.reservedPaidMicros,
		billed: lease.billedMinutes,
		usedFree: lease.billedFreeMinutes,
		cost: lease.paidMicros,
	};
}

function expected(h: History) {
	let money = Math.min(
		h.accountCap - h.accountSpent,
		h.providerCap - h.providerSpent,
	);
	let credits = h.free;
	let slots = h.slots;
	const rows: ReturnType<typeof row>[] = [];
	const journal: string[] = [];
	const audit: { account: string; job: number; at: string }[] = [];
	function record(type: string, job: number, at: string) {
		journal.push(type);
		audit.push({ account: "ci", job, at });
	}
	function reserve(job: number, minute = 0) {
		const heldFree = Math.min(credits, 2);
		const heldCost = Math.ceil((2 - heldFree) * h.rate);
		if (money < heldCost || slots === 0 || minute + 2 > h.validMinutes) return;
		credits -= heldFree;
		money -= heldCost;
		slots--;
		rows.push({
			job,
			workflowRun: job + 100,
			runAttempt: 1,
			jobName: `build-${job}`,
			repository: ["example/repo", 17, 41],
			runnerBound: true,
			memoryClass: "heavy",
			memoryMb: 4096,
			payer: ["github", "payer"],
			offer: "runner",
			rate: h.rate,
			creditExpiry: clock(h.validMinutes * 60000),
			attempt: 1,
			createdAt: job === 3 ? clock(minute * 60000) : now,
			state: "reserved",
			host: 0,
			settled: "",
			completed: "",
			provenance: "",
			heldMinutes: 2,
			heldFree,
			heldCost,
			billed: 0,
			usedFree: 0,
			cost: 0,
		});
		record("ci.LeaseReserved", job, job === 3 ? clock(minute * 60000) : now);
	}
	const snapshot = () => ({
		rows: rows.map((r) => ({ ...r })),
		journal: [...journal],
		audit: [...audit],
	});
	reserve(1);
	const first = snapshot();
	reserve(2);
	const second = snapshot();
	const reportMinute = h.billed + h.reportDelayMinutes;
	const a = rows.find((r) => r.job === 1);
	if (a) {
		a.state = "completed";
		a.host = 1;
		a.settled = clock(reportMinute * 60000);
		a.completed = clock(h.billed * 60000);
		a.provenance = "estimated";
		a.billed = h.billed;
		a.usedFree =
			h.billed <= h.validMinutes ? Math.min(h.billed, a.heldFree) : 0;
		a.cost = Math.ceil((h.billed - a.usedFree) * h.rate);
		credits += a.heldFree - a.usedFree;
		money += a.heldCost - a.cost;
		slots++;
		record("ci.HostSettled", 1, clock(reportMinute * 60000));
		if (a.cost > a.heldCost)
			record("ci.BudgetOverrun", 1, clock(reportMinute * 60000));
	}
	const settled = snapshot();
	reserve(3, reportMinute);
	return [first, first, second, settled, settled, settled, snapshot()];
}

const exactCap: History = {
	accountCap: 4,
	providerCap: 4,
	accountSpent: 0,
	providerSpent: 0,
	free: 1,
	rate: 4,
	slots: 3,
	billed: 0,
	validMinutes: 4,
	reportDelayMinutes: 0,
};

oracleProperty({
	id: "lease-budget-conservation",
	owns: [
		"src/store.ts#LeaseStore.reserve",
		"src/store.ts#LeaseStore.settle",
		"src/store.ts#LeaseStore.rebuild",
	],
	law: {
		statement:
			"For every host history, a hold uses available money, minutes and a slot once; settlement replaces it with actual usage, and replay preserves the next admission.",
		authority:
			"packages/internal/ci/README.md, Lease stores and Apply routing and budgets",
		limits:
			"One provider and budget period, quarter-minute host billing, fixed snapshot, and the local SQLite lease store.",
	},
	histories: {
		arbitrary: history,
		runs: 25,
		fixedSeeds: [5081],
		bases: 1,
		states: [
			"exact ceiling and refund",
			"settled overrun",
			"credits expire at completion",
			"completed after expiry",
		],
		constructed: [
			{
				name: "completed on expiry",
				enters: ["credits expire at completion"],
				build: () => ({ ...exactCap, billed: 4, reportDelayMinutes: 1 }),
			},
			{
				name: "completed after expiry",
				enters: ["completed after expiry"],
				build: () => ({ ...exactCap, billed: 5 }),
			},
			{
				name: "spent to the ceiling then refunded",
				enters: ["exact ceiling and refund"],
				build: () => exactCap,
			},
			{
				name: "actual usage exceeded the hold",
				enters: ["settled overrun"],
				build: () => ({ ...exactCap, billed: 4 }),
			},
		],
	},
	model: expected,
	driver(h, observe) {
		const store = new LeaseStore(":memory:", undefined, {
			providers: oracleProviders,
		});
		try {
			const account = create(AccountSchema, {
				id: "ci",
				maxRuntimeMinutes: 1,
				startupMinutes: 1,
				budgetMicros: h.accountCap,
				spentMicros: h.accountSpent,
				offers: [
					create(OfferSchema, {
						id: "runner",
						provider: "github",
						providerAccountId: "payer",
						backend: "gh-actions",
						runsOn: "ubuntu-24.04",
						sourceUrl: "https://example.test/usage",
						enabled: true,
						bridgeAcknowledged: true,
						observedAt: now,
						validUntil: clock(h.validMinutes * 60000),
						budgetMicros: h.providerCap,
						spentMicros: h.providerSpent,
						freeMinutes: h.free,
						priceMicrosPerMinute: h.rate,
						concurrency: h.slots,
					}),
				],
			});
			const reserve = (id: number, time = now) =>
				store.reserve(
					account,
					create(JobSchema, {
						id,
						runId: id + 100,
						runAttempt: 1,
						repositoryId: 17,
						installationId: 41,
						name: `build-${id}`,
						memoryClass: "heavy",
						memoryMb: 4096,
						repository: "example/repo",
						action: "queued",
					}),
					time,
				);
			const snapshot = (checkpoint: string) =>
				observe(checkpoint, {
					rows: store
						.all()
						.map(row)
						.sort((a, b) => a.job - b.job),
					journal: store.events().map((e) => e.type),
					audit: store.events().map((e) => ({
						account: e.accountId,
						job: store.get(e.leaseId)?.jobId,
						at: e.at,
					})),
				});

			const abort = new Error("abandon tentative hold");
			store.atomic(() => {
				try {
					store.atomic(() => {
						reserve(909);
						throw abort;
					});
				} catch (error) {
					if (error !== abort) throw error;
				}
			});
			const first = reserve(1);
			observe(
				"held duration",
				first &&
					ciLeasePolicyMeasurements(first, store.all(), 0)?.find(
						(m) => m.key === "work.duration",
					)?.value,
			);
			snapshot("reserve first");
			const repeated = reserve(1);
			observe("duplicate lease identity", repeated?.id === first?.id);
			snapshot("duplicate reserve");
			const second = reserve(2);
			snapshot("reserve second");

			let invalidCharge = "skipped";
			if (first && h.rate > 1) {
				try {
					store.settle(first.id, 1, Number.MAX_SAFE_INTEGER, now);
					invalidCharge = "accepted";
				} catch (error) {
					invalidCharge =
						error instanceof Error ? error.message : String(error);
				}
			}
			observe("invalid charge", invalidCharge);
			const completion = clock(h.billed * 60000);
			const report = clock((h.billed + h.reportDelayMinutes) * 60000);
			const settle = () =>
				store.settle(
					first?.id ?? "absent",
					1,
					h.billed,
					report,
					undefined,
					completion,
				);
			const settled = settle();
			snapshot("settled");
			const duplicate = settle();
			snapshot("duplicate settlement");
			store.rebuild();
			snapshot("rebuild");
			const third = reserve(3, report);
			snapshot("reserve after rebuild");
			observe(
				"returned commitments",
				[first, second, settled, duplicate, third].map((l) => l && row(l)),
			);
		} catch (error) {
			observe("error", error instanceof Error ? error.message : String(error));
		} finally {
			store.close();
		}
	},
	reached(h, _trace, states) {
		const reached: string[] = [];
		if (states[0]?.rows.some((r) => r.heldFree > 0)) {
			if (h.billed === h.validMinutes)
				reached.push("credits expire at completion");
			if (h.billed > h.validMinutes) reached.push("completed after expiry");
		}
		if (states.some((s) => s.journal.includes("ci.BudgetOverrun")))
			reached.push("settled overrun");
		if (
			h.billed === 0 &&
			states[0]?.rows[0]?.heldCost ===
				Math.min(
					h.accountCap - h.accountSpent,
					h.providerCap - h.providerSpent,
				) &&
			states[2]?.rows.length === 1 &&
			states[6]?.rows.some((r) => r.job === 3)
		)
			reached.push("exact ceiling and refund");
		return reached;
	},
	check(h, trace, snapshots) {
		return (
			differs(
				"invalid charge",
				law,
				trace.find((t) => t.checkpoint === "invalid charge")?.value,
				snapshots[0]?.rows.length && h.rate > 1
					? "unsafe settlement cost"
					: "skipped",
			) ??
			differs(
				"returned commitments",
				law,
				trace.find((t) => t.checkpoint === "returned commitments")?.value,
				[
					snapshots[0]?.rows.find((r) => r.job === 1),
					snapshots[2]?.rows.find((r) => r.job === 2),
					snapshots[3]?.rows.find((r) => r.job === 1),
					undefined,
					snapshots[6]?.rows.find((r) => r.job === 3),
				],
			) ??
			differs(
				"held duration",
				law,
				trace.find((t) => t.checkpoint === "held duration")?.value,
				snapshots[0]?.rows.length ? 120000 : undefined,
			) ??
			differs(
				"duplicate lease identity",
				law,
				trace.find((t) => t.checkpoint === "duplicate lease identity")?.value,
				true,
			) ??
			differs(
				"budget history",
				law,
				trace
					.filter(
						(t) =>
							t.checkpoint !== "duplicate lease identity" &&
							t.checkpoint !== "held duration" &&
							t.checkpoint !== "returned commitments" &&
							t.checkpoint !== "invalid charge",
					)
					.map((t) => t.value),
				snapshots,
			) ??
			pass
		);
	},
	calibrations: [
		{
			name: "rebuild drops the financial liabilities",
			law,
			history: { constructed: "spent to the ceiling then refunded" },
			corrupt: (trace) =>
				trace.map((entry) =>
					entry.checkpoint === "rebuild"
						? { ...entry, value: { rows: [], journal: [] } }
						: entry,
				),
		},
	],
});

const fixture = readFileSync(
	new URL("../data-models/fixtures/valid/configuration.json", import.meta.url),
	"utf8",
);
function readyRunner() {
	const config = parseConfiguration(fixture, oracleProviders);
	const a = config.accounts[0];
	const o = a?.offers[0];
	if (!a || !o) throw new Error("missing configured runner");
	a.maxRuntimeMinutes = 1;
	a.startupMinutes = 1;
	Object.assign(o, {
		backend: "gh-actions",
		freeMinutes: 2,
		enabled: true,
		bridgeAcknowledged: true,
		observedAt: now,
		validUntil: clock(300000),
	});
	return { config, account: a };
}
const identityLaw = "queued demand keeps its own funding deadline";
oracleProperty({
	id: "lease-queue-budget-replay",
	owns: [
		"src/store.ts#LeaseStore.reserve",
		"src/store.ts#LeaseStore.rebuild",
		"src/store.ts#LeaseStore.expireQueued",
		"src/store.ts#LeaseStore.observe",
		"src/store.ts#LeaseStore.withdrawQueuedJob",
		"src/store.ts#LeaseStore.clearAssignedJob",
	],
	law: {
		statement:
			"For every two queued jobs, the first job's exclusive deadline expires only its demand. The second job can reserve until its own deadline. An observed running job keeps its host funded after expiry, including when GitHub chooses a different job. Journal replay preserves the assignment and hold.",
		authority:
			"packages/internal/ci/README.md, Apply routing and budgets and Lease stores",
		limits:
			"One funded GitHub offer and a verified assignment before host startup.",
	},
	histories: {
		arbitrary: fc.record({
			separation: fc.integer({ min: 1, max: 500 }),
			atSecondDeadline: fc.boolean(),
			secondFirst: fc.boolean(),
			difference: fc.constantFrom("job", "repository", "attempt"),
			assignment: fc.constantFrom(
				"original",
				"different",
				"untouched",
				"dispatching",
			),
		}),
		runs: 12,
		fixedSeeds: [9002],
		bases: 1,
		states: [
			"one deadline expired",
			"both deadlines expired",
			"assigned another job",
			"untouched reservation",
			"dispatch started",
		],
		constructed: [
			{
				name: "one job still eligible",
				enters: ["one deadline expired"],
				build: (h) => ({ ...h, atSecondDeadline: false }),
			},
			{
				name: "GitHub chose another job for the funded host",
				enters: ["assigned another job"],
				build: (h) => ({
					...h,
					atSecondDeadline: false,
					assignment: "different" as const,
				}),
			},
			{
				name: "expire a reserved host before dispatch",
				enters: ["untouched reservation"],
				build: (h) => ({
					...h,
					atSecondDeadline: false,
					assignment: "untouched" as const,
				}),
			},
			{
				name: "dispatch began before the queue deadline",
				enters: ["dispatch started"],
				build: (h) => ({
					...h,
					atSecondDeadline: false,
					assignment: "dispatching" as const,
				}),
			},
			{
				name: "second deadline inclusive refusal",
				enters: ["both deadlines expired"],
				build: (h) => ({ ...h, atSecondDeadline: true }),
			},
		],
	},
	model(h) {
		const assigned =
			h.assignment === "different" || h.assignment === "original";
		const redirected = !h.atSecondDeadline && h.assignment === "different";
		const waiting = redirected ? [h.difference === "job" ? 2 : 1] : [];
		return {
			owners: ["example", "example"],
			unboundRequests: [false, false, false, false, false, false],
			completedRequestFunded: false,
			staleRevisionRefused: true,
			withdrawn: true,
			originalDemandExpired: h.atSecondDeadline
				? null
				: redirected || h.assignment === "untouched",
			assignedDemandExpired: h.atSecondDeadline || !assigned ? null : false,
			earlyExpiry: false,
			firstExpired: true,
			funded: !h.atSecondDeadline,
			waitingBeforeExpiry: waiting,
			replayedBeforeExpiry: waiting,
			pendingBeforeReplay: [],
			pendingAfterReplay: [],
			leaseStates: h.atSecondDeadline
				? []
				: [
						assigned
							? "reserved"
							: h.assignment === "untouched"
								? "cancelled"
								: "dispatching",
					],
			assignmentPinned: !h.atSecondDeadline && assigned,
			firstFundedAfterReplay: false,
			duplicate:
				!h.atSecondDeadline && h.assignment === "dispatching" ? "same" : null,
		};
	},
	driver(h, observe) {
		const store = new LeaseStore(":memory:", undefined, {
			providers: oracleProviders,
		});
		try {
			const { config, account: a } = readyRunner();
			const connection = config.connections[0];
			if (!connection) throw new Error("missing configured repository");
			config.connections.push({
				...connection,
				repositoryId: 2,
				repository: "example/second",
			});
			config.connections.push({
				...connection,
				repositoryId: 5,
				repository: "example/public",
				isolatedOnly: true,
				publicRepositoryAcknowledged: true,
				acceptAllMatchingRepositoryJobs: true,
				allowedEvents: [],
				allowedRefs: [],
				bridgeWorkflow: "",
				bridgeRef: "",
				bridgeSha: "",
				dispatcherActorId: 0,
			});
			store.configure(config, 0, now);
			const job = (id: number, deadline: number) =>
				create(JobSchema, {
					id,
					runId: id,
					runAttempt: 1,
					repositoryId: 1,
					installationId: 1,
					repository: "example/repository",
					action: "queued",
					queueDeadlineAt: clock(deadline),
				});
			const completed = job(4, 60000);
			store.observe({ ...completed, action: "completed" }, now);
			const completedRequestFunded = !!store.reserve(a, completed, now);
			const unbound = job(3, h.separation);
			const unboundRequests = [
				store.reserve(a, { ...unbound, isolatedRequired: true }, now),
				store.reserve(a, { ...unbound, repositoryId: 99 }, now),
				store.reserve(a, { ...unbound, installationId: 2 }, now),
				store.reserve(a, { ...unbound, repository: "other/repo" }, now),
				store.reserve({ ...a, id: "other" }, unbound, now),
				store.reserve(
					a,
					{ ...unbound, repositoryId: 5, repository: "example/public" },
					now,
				),
			].map(Boolean);
			const earlier = job(1, h.separation);
			const later = job(h.difference === "job" ? 2 : 1, h.separation + 1);
			if (h.difference === "attempt") later.runAttempt = 2;
			if (h.difference === "repository") {
				later.repositoryId = 2;
				later.repository = "example/second";
			}
			for (const demand of h.secondFirst ? [later, earlier] : [earlier, later])
				store.queue(demand, now);
			const owners = store
				.events()
				.filter((e) => e.type === "ci.JobQueued")
				.map((e) => e.accountId);
			let staleRevisionRefused = false;
			try {
				store.expireQueued(earlier, clock(h.separation), 2);
			} catch (cause) {
				staleRevisionRefused =
					cause instanceof Error &&
					cause.message === "configuration revision conflict";
			}
			const earlyExpiry = store.expireQueued(earlier, clock(h.separation - 1));
			const firstExpired = store.expireQueued(earlier, clock(h.separation));
			const at = clock(h.separation + Number(h.atSecondDeadline));

			const selected = store.reserve(
				a,
				{ ...later, queueDeadlineAt: clock(60000) },
				at,
			);
			const actual = {
				...later,
				id: h.assignment === "different" ? 83 : later.id,
			};
			const observing =
				h.assignment === "original" || h.assignment === "different";
			if (selected && h.assignment === "dispatching")
				store.transition(
					selected.id,
					["reserved"],
					(lease) => {
						lease.state = "dispatching";
					},
					"ci.LeaseDispatching",
					at,
				);
			if (selected && h.assignment === "different") store.queue(actual, at);
			if (selected && observing)
				store.observe(
					{ ...actual, runnerName: selected.runnerName, action: "in_progress" },
					at,
				);

			if (selected) store.queue(later, at);
			if (selected && h.assignment === "different")
				store.observe(
					{ ...actual, runnerName: selected.runnerName, action: "in_progress" },
					at,
				);
			const waitingBeforeExpiry = store.pendingJobs().map((job) => job.id);
			store.rebuild();
			const replayedBeforeExpiry = store.pendingJobs().map((job) => job.id);

			const originalDemandExpired = selected
				? store.expireQueued(later, clock(h.separation + 1), 1)
				: null;
			const assignedDemandExpired =
				selected && observing
					? store.expireQueued(actual, clock(h.separation + 1), 1)
					: null;
			const withdrawal = job(88, 60000);
			store.queue(withdrawal, at);
			const withdrawn = store.withdrawQueuedJob(withdrawal, at, 1);
			const assignment = store.assignedJob(actual);
			const pendingBeforeReplay = store.pendingJobs().map((job) => job.id);
			store.rebuild();
			const replayed = store.assignedJob(actual);
			const duplicate = store.reserve(a, later, at);
			observe("replayed demands", {
				owners,
				unboundRequests,
				completedRequestFunded,
				staleRevisionRefused,
				withdrawn,
				originalDemandExpired,
				assignedDemandExpired,
				earlyExpiry,
				firstExpired,
				funded: !!selected,
				waitingBeforeExpiry,
				replayedBeforeExpiry,
				pendingBeforeReplay,
				pendingAfterReplay: store.pendingJobs().map((j) => j.id),
				leaseStates: store.all().map((lease) => lease.state),
				assignmentPinned:
					!!assignment &&
					assignment.version === replayed?.version &&
					replayed.leaseId === selected?.id,
				firstFundedAfterReplay: !!store.reserve(a, earlier, at),
				duplicate: duplicate
					? duplicate.id === selected?.id
						? "same"
						: "new"
					: null,
			});
			if (assignment && selected) {
				store.settle(selected.id, actual.id, 0, at);
				const stale = store.clearAssignedJob(actual, selected.id, "stale", at);
				const cleared = store.clearAssignedJob(
					actual,
					selected.id,
					assignment.version,
					at,
				);
				store.rebuild();
				observe("verified assignment release", [
					stale,
					cleared,
					!!store.assignedJob(actual),
				]);
			}
		} catch (e) {
			observe("error", e instanceof Error ? e.message : String(e));
		} finally {
			store.close();
		}
	},
	reached(h) {
		const reached = [
			h.atSecondDeadline ? "both deadlines expired" : "one deadline expired",
		];
		if (!h.atSecondDeadline && h.assignment === "different")
			reached.push("assigned another job");
		if (!h.atSecondDeadline && h.assignment === "untouched")
			reached.push("untouched reservation");
		if (!h.atSecondDeadline && h.assignment === "dispatching")
			reached.push("dispatch started");
		return reached;
	},
	check(_h, trace, expected) {
		return (
			differs("replayed demands", identityLaw, trace[0]?.value, expected) ??
			differs(
				"verified assignment release",
				identityLaw,
				trace[1]?.value,
				expected.assignmentPinned ? [false, true, false] : undefined,
			) ??
			pass
		);
	},
	calibrations: [
		{
			name: "losing the surviving assignment admits a duplicate",
			law: identityLaw,
			history: { constructed: "one job still eligible" },
			corrupt: (trace) =>
				trace.map((t) => ({
					...t,
					value: { ...Object(t.value), duplicate: "new" },
				})),
		},
	],
});

const retryLaw = "only the same demand inherits lease history";
const retryFields = ["same", "repository", "job", "attempt"] as const;
function neighboringRunners() {
	const { config, account } = readyRunner();
	const binding = config.connections[0];
	if (!binding) throw new Error("missing connected repository");
	const sibling = create(AccountSchema, {
		...account,
		id: "sibling",
		offers: account.offers.map((offer) => ({
			...offer,
			providerAccountId: "sibling-payer",
		})),
	});
	config.accounts.unshift(sibling);
	config.connections.unshift({
		...binding,
		accountId: sibling.id,
		repositoryId: 2,
		installationId: 2,
		repository: "example/sibling",
	});
	const demand = create(JobSchema, {
		id: 7,
		runId: 23,
		runAttempt: 1,
		repositoryId: binding.repositoryId,
		installationId: binding.installationId,
		repository: binding.repository,
		action: "queued",
	});
	return { config, account, sibling, demand };
}

const bindingLaw =
	"only the linked repository receives its account's queue budget";
oracleProperty({
	id: "ci-queue-repository-budget",
	owns: ["src/store.ts#LeaseStore.queueInside"],
	law: {
		statement:
			"A queue receipt takes its time budget from the account owning its repository ID, installation and case-insensitive repository name. A mismatched receipt cannot inherit a sibling's budget.",
		authority: "packages/internal/ci/README.md, Apply routing and budgets",
		limits: "Two connected accounts, one with a queue-duration limit.",
	},
	histories: [
		"linked",
		"repository ID",
		"installation",
		"repository name",
	] as const,
	label: (field) => field,
	model: (field) => (field === "linked" ? clock(2500) : ""),
	driver(field, observe) {
		const store = new LeaseStore(":memory:", undefined, {
			providers: oracleProviders,
		});
		try {
			const { config, sibling, demand } = neighboringRunners();
			sibling.budgetPolicy = {
				schemaVersion: "hobo.budget-policy/v1",
				tenantId: "tenant",
				budgetId: "sibling",
				periodId: "month",
				revision: "r1",
				workloads: ["ci"],
				currency: "USD",
				limitMicros: 0,
				objective: "min-cost",
				enforcement: "conservative",
				periodKind: "manual",
				constraints: [
					{
						key: "ci.queue.duration",
						workload: "ci",
						unit: "ms",
						maximum: 2500,
					},
				],
			};
			store.configure(config, 0, now);
			store.queue(
				{
					...demand,
					repositoryId: field === "repository ID" ? demand.repositoryId : 2,
					installationId: field === "installation" ? demand.installationId : 2,
					repository:
						field === "repository name" ? demand.repository : "EXAMPLE/SIBLING",
				},
				now,
			);
			store.rebuild();
			observe(
				"deadline",
				store.pendingJobs().map((job) => job.queueDeadlineAt),
			);
		} catch (cause) {
			observe(
				"deadline",
				cause instanceof Error ? cause.message : String(cause),
			);
		} finally {
			store.close();
		}
	},
	check(_h, trace, expected) {
		return differs("deadline", bindingLaw, trace[0]?.value, [expected]) ?? pass;
	},
	calibrations: [
		{
			name: "funding a receipt for a different repository ID",
			law: bindingLaw,
			history: { enumerated: 1 },
			corrupt: (trace) =>
				trace.map((entry) => ({ ...entry, value: [clock(2500)] })),
		},
	],
});

const redeliveryLaw = "one live hold per unassigned job attempt";
oracleProperty({
	id: "ci-job-redelivery",
	owns: [
		"src/store.ts#LeaseStore.reserve",
		"src/store.ts#LeaseStore.queueInside",
		"src/store.ts#LeaseStore.observe",
	],
	law: {
		statement:
			"Only the linked account can reserve. Completed or assigned demand cannot re-enter the queue. A retry reuses its existing host while that host is unassigned or names this job, even before GitHub reports it in progress.",
		authority: "packages/internal/ci/README.md, Lease stores",
		limits:
			"One original demand plus a runner which GitHub may give to another job.",
	},
	histories: [
		"fresh",
		"completed",
		"assigned elsewhere",
		"unassigned host",
		"named host",
	] as const,
	label: (state) => state,
	model(state) {
		return {
			siblingHold: false,
			unknownHold: false,
			pending: state === "fresh" ? [7] : [],
			receipts: state === "fresh" ? 1 : 0,
			hold:
				state === "fresh"
					? "new"
					: state === "completed" || state === "assigned elsewhere"
						? "none"
						: "same",
			holds: state === "completed" ? 0 : 1,
		};
	},
	driver(state, observe) {
		const store = new LeaseStore(":memory:", undefined, {
			providers: oracleProviders,
		});
		try {
			const { config, account, sibling, demand } = neighboringRunners();
			store.configure(config, 0, now);
			const siblingHold = !!store.reserve(sibling, demand, now);
			const unknownHold = !!store.reserve(
				{ ...account, id: "unknown" },
				demand,
				now,
			);
			let host: Lease | undefined;
			if (state === "completed") {
				store.observe({ ...demand, action: "completed" }, now);
			} else if (state !== "fresh") {
				host = store.reserve(
					account,
					state === "assigned elsewhere" ? { ...demand, id: 8 } : demand,
					now,
				);
				if (!host) throw new Error("missing funded host");
				if (state !== "unassigned host") {
					store.observe(
						{
							...demand,
							runnerName: host.runnerName,
							action: state === "assigned elsewhere" ? "in_progress" : "queued",
						},
						clock(1),
					);
				}
			}
			store.rebuild();
			store.queue(demand, clock(2));
			store.queue(demand, clock(3));
			const pending = store.pendingJobs().map((job) => job.id);
			const receipts = store
				.events()
				.filter((event) => event.type === "ci.JobQueued").length;
			const result = store.reserve(account, demand, clock(4));
			observe("redelivery", {
				siblingHold,
				unknownHold,
				pending,
				receipts,
				hold: !result ? "none" : result.id === host?.id ? "same" : "new",
				holds: store.all().length,
			});
		} catch (cause) {
			observe(
				"redelivery",
				cause instanceof Error ? cause.message : String(cause),
			);
		} finally {
			store.close();
		}
	},
	check(_h, trace, expected) {
		return (
			differs("redelivery", redeliveryLaw, trace[0]?.value, expected) ?? pass
		);
	},
	calibrations: [
		{
			name: "creating a new host for an observed runner",
			law: redeliveryLaw,
			history: { enumerated: 4 },
			corrupt: (trace) =>
				trace.map((entry) => ({
					...entry,
					value: { ...Object(entry.value), hold: "new" },
				})),
		},
	],
});

const expiryLaw = "only untouched demand with a reached deadline expires";
oracleProperty({
	id: "ci-queue-expiry",
	owns: [
		"src/store.ts#LeaseStore.expireQueued",
		"src/store.ts#LeaseStore.queueInside",
	],
	law: {
		statement:
			"Expiry uses the stored deadline, leaves neighboring hosts funded and records one terminal event per demand. Missing deadlines and invalid times cannot authorize expiry. Naming a revision without a matching active configuration gives a revision conflict and leaves the pending demand and journal intact.",
		authority:
			"packages/internal/ci/README.md, Apply routing and budgets; Lease stores",
		limits:
			"Unconfigured queued demand, or an account-local host and two jobs separated by one identity field.",
	},
	histories: ["repository", "job", "attempt", "no configuration"] as const,
	label: (field) =>
		field === "no configuration"
			? "revision-bound expiry before first configuration"
			: `neighbors differ by ${field}`,
	model: (field) =>
		field === "no configuration"
			? {
					refusal: {
						name: "Error",
						message: "configuration revision conflict",
					},
					pending: [[3, 80, 2, clock(10)]],
					journal: ["ci.JobQueued"],
					pendingPreserved: true,
					journalPreserved: true,
				}
			: {
					staleRevision: "configuration revision conflict",
					absentDeadline: false,
					invalidDeadline: false,
					invalidClock: false,
					expired: true,
					redelivered: true,
					journal: [1, 2].map(() => ({
						type: "ci.JobExpired",
						at: clock(10),
						account: field === "repository" ? "" : "example",
					})),
					neighbor: "reserved",
					pending: 0,
				},
	driver(field, observe) {
		const store = new LeaseStore(":memory:", undefined, {
			providers: oracleProviders,
		});
		try {
			if (field === "no configuration") {
				const demand = create(JobSchema, {
					id: 80,
					repositoryId: 3,
					repository: "example/repository",
					installationId: 1,
					runId: 9,
					runAttempt: 2,
					action: "queued",
					queueDeadlineAt: clock(10),
				});
				store.queue(demand, now);
				const pending = store.pendingJobs();
				const journal = store.events();
				let refusal: unknown;
				try {
					store.expireQueued(demand, clock(10), 1);
				} catch (error) {
					refusal =
						error instanceof Error
							? { name: error.name, message: error.message }
							: String(error);
				}
				observe("expiry", {
					refusal,
					pending: pending.map((job) => [
						job.repositoryId,
						job.id,
						job.runAttempt,
						job.queueDeadlineAt,
					]),
					journal: journal.map((event) => event.type),
					pendingPreserved: isDeepStrictEqual(store.pendingJobs(), pending),
					journalPreserved: isDeepStrictEqual(store.events(), journal),
				});
				return;
			}
			const { config, account } = readyRunner();
			const binding = config.connections[0];
			if (!binding) throw new Error("missing connected repository");
			binding.repositoryId = 3;
			store.configure(config, 0, now);
			const neighbor = create(JobSchema, {
				id: 70,
				repositoryId: 3,
				runId: 9,
				runAttempt: 1,
				installationId: 1,
				repository: "example/repository",
				action: "queued",
				queueDeadlineAt: clock(100),
			});
			const host = store.reserve(account, neighbor, now);
			if (!host) throw new Error("missing neighboring host");
			const demand = { ...neighbor, queueDeadlineAt: clock(10) };
			if (field === "repository") demand.repositoryId++;
			if (field === "job") demand.id++;
			if (field === "attempt") demand.runAttempt++;
			const missing = { ...demand, id: 80, queueDeadlineAt: "" };
			const absentDeadline = store.expireQueued(missing, now);
			const invalidDeadline = store.expireQueued(
				{ ...missing, queueDeadlineAt: "invalid" },
				now,
			);
			let staleRevision = "";
			try {
				store.expireQueued(demand, now, 0);
			} catch (e) {
				staleRevision = e instanceof Error ? e.message : String(e);
			}
			store.queue(demand, now);
			const invalidClock = store.expireQueued(demand, "invalid");
			const expired = store.expireQueued(
				{ ...demand, queueDeadlineAt: clock(20) },
				clock(10),
			);
			const redelivered = store.expireQueued(demand, clock(11));

			store.queue({ ...demand, id: 90 }, clock(10));
			store.rebuild();
			observe("expiry", {
				staleRevision,
				absentDeadline,
				invalidDeadline,
				invalidClock,
				expired,
				redelivered,
				journal: store
					.events()
					.filter((e) => e.type === "ci.JobExpired")
					.map((e) => ({ type: e.type, at: e.at, account: e.accountId })),
				neighbor: store.get(host.id)?.state,
				pending: store.pendingJobs().length,
			});
		} catch (cause) {
			observe("expiry", cause instanceof Error ? cause.message : String(cause));
		} finally {
			store.close();
		}
	},
	check(_h, trace, expected) {
		return differs("expiry", expiryLaw, trace[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "expiring a neighboring host",
			law: expiryLaw,
			history: { enumerated: 0 },
			corrupt: (trace) =>
				trace.map((entry) => ({
					...entry,
					value: { ...Object(entry.value), neighbor: "cancelled" },
				})),
		},
	],
});

oracleProperty({
	id: "ci-lease-retry-budget",
	owns: ["src/store.ts#LeaseStore.reserve"],
	law: {
		statement:
			"A retry keeps its earliest funded deadline and increments its attempt. Changing the repository, job or run attempt starts a new demand.",
		authority:
			"docs/design/shared-budget-policy.md, CI-local constraints; packages/internal/ci/README.md, Lease stores",
		limits:
			"One cancelled reservation persisted before a queue event, rebuilt before the next admission.",
	},
	histories: retryFields.flatMap((field) =>
		[false, true].map((expired) => ({ field, expired })),
	),
	label: ({ field, expired }) =>
		`${field} demand ${expired ? "at" : "before"} original deadline`,
	model({ field, expired }) {
		if (field === "same" && expired) return null;
		return {
			attempt: field === "same" ? 2 : 1,
			deadline: clock(field === "same" ? 2 : 10),
		};
	},
	driver({ field, expired }, observe) {
		const store = new LeaseStore(":memory:", undefined, {
			providers: oracleProviders,
		});
		try {
			const { account } = readyRunner();
			const original = create(JobSchema, {
				id: 1,
				runId: 8,
				runAttempt: 1,
				repositoryId: 3,
				installationId: 1,
				repository: "example/repository",
				action: "queued",
				queueDeadlineAt: clock(2),
			});
			const held = store.reserve(account, original, now);
			if (!held) throw new Error("missing original hold");
			store.transition(
				held.id,
				["reserved"],
				(lease) => {
					lease.state = "cancelled";
				},
				"ci.LeaseCancelled",
				now,
			);
			store.rebuild();
			const retry = { ...original, queueDeadlineAt: clock(10) };
			if (field === "attempt") retry.runAttempt++;
			if (field === "repository") retry.repositoryId++;
			if (field === "job") retry.id++;
			const next = store.reserve(account, retry, clock(expired ? 2 : 1));
			observe(
				"retry",
				next
					? {
							attempt: next.budgetAdmissionAttempt,
							deadline: next.queueDeadlineAt,
						}
					: null,
			);
		} catch (cause) {
			observe("retry", cause instanceof Error ? cause.message : String(cause));
		} finally {
			store.close();
		}
	},
	check(_h, trace, expected) {
		return differs("retry", retryLaw, trace[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "renewing an expired retry",
			law: retryLaw,
			history: { enumerated: 1 },
			corrupt: (trace) =>
				trace.map((t) => ({
					...t,
					value: { attempt: 2, deadline: clock(10) },
				})),
		},
	],
});
