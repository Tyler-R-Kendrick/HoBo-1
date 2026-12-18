import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { create, toJsonString } from "@bufbuild/protobuf";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { githubCiProviders as oracleProviders } from "../../../providers/ci/runner-catalog/src/provider-contracts.js";
import {
	CiEventSchema,
	JobSchema,
	type Lease,
	LeaseSchema,
} from "../src/_generated/ci_pb.js";
import { parseConfiguration } from "../src/config.js";
import { LeaseStore } from "../src/store.js";

const at = "2026-12-01T00:00:01.000Z";
const earlier = "2026-12-01T00:00:00.000Z";
const fixture = readFileSync(
	new URL("../data-models/fixtures/valid/configuration.json", import.meta.url),
	"utf8",
);
const demand = create(JobSchema, {
	id: 7,
	repositoryId: 1,
	repository: "example/repository",
	installationId: 1,
	runId: 70,
	runAttempt: 1,
	action: "in_progress",
	runnerName: "runner-first",
});
function host(
	id: string,
	fields: Partial<Omit<Lease, "$typeName" | "$unknown">> = {},
) {
	return create(LeaseSchema, {
		id,
		accountId: "example",
		offerId: "github",
		provider: "github",
		providerAccountId: "payer",
		repositoryId: 1,
		repository: "example/repository",
		installationId: 1,
		jobId: 7,
		originalRunId: 70,
		runAttempt: 1,
		runnerName: `runner-${id}`,
		state: "reserved",
		createdAt: earlier,
		reservedMinutes: 2,
		reservedPaidMicros: 12,
		priceMicrosPerMinute: 6,
		...fields,
	});
}
function recovered(hosts: Lease[], configured = true, kubernetes = false) {
	const db = new DatabaseSync(":memory:");
	const store = new LeaseStore(":memory:", db, { providers: oracleProviders });
	if (configured) {
		const config = parseConfiguration(fixture, oracleProviders);
		if (kubernetes) {
			const offer = config.accounts[0]?.offers[0];
			if (!offer) throw new Error("missing offer fixture");
			offer.provider = "kubernetes";
			offer.backend = "isolated-container";
			offer.runsOn = "kubernetes-isolated";
			offer.priceMicrosPerMinute = 0;
		}
		store.configure(config, 0, earlier);
	}
	for (const row of hosts) {
		db.prepare("INSERT INTO events(body) VALUES (?)").run(
			toJsonString(
				CiEventSchema,
				create(CiEventSchema, {
					type:
						row.state === "completed" ? "ci.HostSettled" : "ci.LeaseReserved",
					at: earlier,
					leaseId: row.id,
					accountId: row.accountId,
					detail: toJsonString(LeaseSchema, row),
				}),
			),
		);
	}
	store.rebuild();
	return store;
}
function financialRows(store: LeaseStore) {
	return store
		.all()
		.map((row) => expectedRow(row))
		.sort((a, b) => a.id.localeCompare(b.id));
}
function expectedRow(row: Lease, changes: Partial<Lease> = {}) {
	const {
		id,
		actualJobId,
		state,
		providerAccountId,
		reservedPaidMicros,
		paidMicros,
	} = { ...row, ...changes };
	return {
		id,
		actualJobId,
		state,
		providerAccountId,
		reservedPaidMicros,
		paidMicros,
	};
}
const withdrawLaw =
	"withdrawal releases only this job's unretained isolated lease";
const withdrawalCases = [
	"unassigned box",
	"same actual job",
	"another actual job",
	"Sandbox",
	"ordinary host",
	"completed",
	"another job",
	"another repository",
	"another attempt",
	"retained",
	"stale configuration",
	"absent configuration",
	"queued",
	"Kubernetes isolated",
	"Kubernetes missing account",
	"Kubernetes missing offer",
	"Kubernetes missing configuration",
] as const;
type Withdrawal = (typeof withdrawalCases)[number];
function withdrawalHost(h: Withdrawal) {
	return host("first", {
		accountId: h === "Kubernetes missing account" ? "other" : "example",
		offerId: h === "Kubernetes missing offer" ? "other" : "github",
		provider: h.startsWith("Kubernetes")
			? "kubernetes"
			: h === "ordinary host"
				? "github"
				: h === "Sandbox"
					? "vercel"
					: "hobo-box-worker",
		actualJobId:
			h === "same actual job" ? 7 : h === "another actual job" ? 8 : 0,
		state: h === "completed" ? "completed" : "reserved",
		jobId: h === "another job" ? 8 : 7,
		repositoryId: h === "another repository" ? 2 : 1,
		runAttempt: h === "another attempt" ? 2 : 1,
	});
}
oracleProperty({
	id: "ci-external-assignment-withdrawal",
	owns: ["src/store.ts#LeaseStore.withdrawQueuedJob"],
	law: {
		statement:
			"Foreign runner custody withdraws queued demand and cancels only this attempt's active isolated host. A retained runner, another assignment, and a stale configuration keep their original holdings. Replaying a withdrawal is idempotent.",
		authority:
			"packages/internal/ci/README.md, Lease stores; packages/ci-gh-actions/src/hosted-relay.ts, yieldForeignRunnerCustody",
		limits:
			"One recovered host or a queued demand in the SQLite partition. Withdrawal changes local custody; a parent release requires separate evidence.",
	},
	histories: withdrawalCases,
	label: (h) => h,
	model(h) {
		const cancel = [
			"unassigned box",
			"same actual job",
			"Sandbox",
			"Kubernetes isolated",
		].includes(h);
		const conflict =
			h === "stale configuration" || h === "absent configuration";
		const outcome = conflict
			? "configuration revision conflict"
			: cancel || h === "queued";
		const journal =
			h === "queued" ? [["ci.JobWithdrawn", at, "example", 7, 1, 1]] : [];
		return {
			outcome,
			retry: conflict ? outcome : false,
			rows:
				h === "queued"
					? []
					: [
							expectedRow(
								withdrawalHost(h),
								cancel ? { state: "cancelled" } : {},
							),
						],
			pending: [],
			journal,
		};
	},
	driver(h, observe) {
		const store = recovered(
			h === "queued" ? [] : [withdrawalHost(h)],
			h !== "absent configuration" && h !== "Kubernetes missing configuration",
			h.startsWith("Kubernetes"),
		);
		try {
			if (h === "queued") store.queue(demand, earlier);
			const withdraw = () => {
				try {
					return store.withdrawQueuedJob(
						demand,
						at,
						h === "Kubernetes missing configuration"
							? undefined
							: h === "stale configuration"
								? 2
								: 1,
						h === "retained" ? "first" : "other",
					);
				} catch (e) {
					return e instanceof Error ? e.message : String(e);
				}
			};
			const outcome = withdraw();
			store.rebuild();
			const retry = withdraw();
			const journal = store
				.events()
				.filter((e) => e.type === "ci.JobWithdrawn")
				.map((e) => {
					const job = JSON.parse(e.detail);
					return [
						e.type,
						e.at,
						e.accountId,
						job.id,
						job.repositoryId,
						job.runAttempt,
					];
				});
			observe("withdrawal", {
				outcome,
				retry,
				rows: financialRows(store),
				pending: store.pendingJobs().map((j) => j.id),
				journal,
			});
		} catch (e) {
			observe("withdrawal", e instanceof Error ? e.message : String(e));
		} finally {
			store.close();
		}
	},
	check(_h, trace, expected) {
		return (
			differs("withdrawal", withdrawLaw, trace[0]?.value, expected) ?? pass
		);
	},
	calibrations: [
		{
			name: "withdrawn lease of another attempt",
			law: withdrawLaw,
			history: { enumerated: 8 },
			corrupt: (trace) =>
				trace.map((e) => ({
					...e,
					value: { ...Object(e.value), outcome: true },
				})),
		},
	],
});

const observationLaw =
	"observations respect runner identity, terminal custody and prior charges";
const observationCases = [
	"pickup",
	"completion",
	"queued",
	"late pickup after completion",
	"wrong repository ID",
	"wrong repository name",
	"wrong installation",
	"unknown runner",
	"case-folded repository",
	"different job already observed",
	"neighbor account",
	"neighbor repository",
	"neighbor job",
	"neighbor attempt",
	"launched duplicate",
	"assigned duplicate",
	"late Sandbox",
	"late completion",
	"ordinary completed",
	"Sandbox still stopping",
	"Sandbox runner still exists",
	"Sandbox without settlement",
	"no runner",
	"pending pickup",
	"pending completion",
] as const;
type Observation = (typeof observationCases)[number];
function observationInputs(h: Observation) {
	const historical = [
		"late Sandbox",
		"late completion",
		"ordinary completed",
		"Sandbox still stopping",
		"Sandbox runner still exists",
		"Sandbox without settlement",
	].includes(h);
	const first = host("first", {
		jobId: 6,
		runnerName: h === "no runner" ? "" : demand.runnerName,
		actualJobId: h === "different job already observed" ? 8 : 0,
		state: historical ? "completed" : "running",
		provider: historical && h !== "ordinary completed" ? "vercel" : "github",
		sandboxStage: historical && h !== "Sandbox still stopping" ? "stopped" : "",
		runnerDeletionConfirmed: historical && h !== "Sandbox runner still exists",
		settledAt: historical && h !== "Sandbox without settlement" ? earlier : "",
		paidMicros: historical ? 9 : 0,
	});
	const second = host("second", {
		accountId: h === "neighbor account" ? "sibling" : "example",
		repositoryId: h === "neighbor repository" ? 2 : 1,
		jobId: ["neighbor job", "pending pickup", "pending completion"].includes(h)
			? 8
			: 7,
		runAttempt: h === "neighbor attempt" ? 2 : 1,
		state: h === "launched duplicate" ? "running" : "reserved",
		actualJobId: h === "assigned duplicate" ? 8 : 0,
	});
	const job = {
		...demand,
		repositoryId: h === "wrong repository ID" ? 2 : 1,
		installationId: h === "wrong installation" ? 2 : 1,
		repository:
			h === "wrong repository name"
				? "example/unrelated"
				: h === "case-folded repository"
					? "EXAMPLE/REPOSITORY"
					: demand.repository,
		action: ["completion", "late completion", "pending completion"].includes(h)
			? "completed"
			: h === "queued"
				? "queued"
				: "in_progress",
		runnerName:
			h === "unknown runner"
				? "another-runner"
				: h === "no runner" || h === "pending completion"
					? ""
					: demand.runnerName,
	};
	return { first, second, job };
}
oracleProperty({
	id: "ci-observed-runner-custody",
	owns: ["src/store.ts#LeaseStore.observe"],
	law: {
		statement:
			"Verified runner observations attribute the actual job without moving the host's costs. Pickup cancels only untouched duplicates for the same account, repository, job and attempt. A terminal Sandbox can supply late job evidence after confirmed cleanup. A delayed pickup never reopens completed demand.",
		authority:
			"packages/internal/ci/README.md, Lease stores; packages/internal/ci/test/configuration-store.test.ts, late Sandbox events",
		limits:
			"Two recovered runner leases with one observation and a journal rebuild. A separate property verifies assignment version fences.",
	},
	histories: observationCases,
	label: (h) => h,
	model(h) {
		const { first, second, job } = observationInputs(h);
		const ignored = [
			"wrong repository ID",
			"wrong repository name",
			"wrong installation",
			"unknown runner",
			"ordinary completed",
			"Sandbox still stopping",
			"Sandbox runner still exists",
			"Sandbox without settlement",
			"no runner",
			"pending completion",
		].includes(h);
		const conflict = h === "different job already observed";
		const seen = !ignored && !conflict;
		const late = h === "late Sandbox" || h === "late completion";
		const assigned =
			seen &&
			job.action === "in_progress" &&
			!late &&
			h !== "late pickup after completion";
		const cancel = [
			"pickup",
			"completion",
			"late completion",
			"case-folded repository",
		].includes(h);
		const journal = [];
		if (job.action === "completed")
			journal.push(["ci.JobCompleted", at, "example", "", 7]);
		if (seen)
			journal.push([
				late ? "ci.LateJobObserved" : "ci.JobObserved",
				at,
				"example",
				"first",
				7,
			]);
		if (assigned) journal.push(["ci.JobAssigned", at, "example", "first", 7]);
		if (cancel) journal.push(["ci.LeaseCancelled", at, "example", "second", 0]);
		return {
			outcome: conflict ? "runner job assignment conflict" : "ok",
			rows: [
				expectedRow(first, seen ? { actualJobId: 7 } : {}),
				expectedRow(second, cancel ? { state: "cancelled" } : {}),
			],
			pending: [],
			assigned: assigned ? "first" : null,
			journal,
		};
	},
	driver(h, observe) {
		const { first, second, job } = observationInputs(h);
		const store = recovered([first, second]);
		try {
			if (h === "pending pickup" || h === "pending completion")
				store.queue(demand, earlier);
			if (h === "late pickup after completion")
				store.observe(
					{ ...demand, action: "completed", runnerName: "" },
					earlier,
				);
			const initial = store.events().length;
			let outcome = "ok";
			try {
				store.observe(job, at);
			} catch (e) {
				outcome = e instanceof Error ? e.message : String(e);
			}
			const journal = store
				.events()
				.slice(initial)
				.map((e) => {
					const body = JSON.parse(e.detail);
					const actual =
						e.type === "ci.JobAssigned"
							? body.job.id
							: e.type === "ci.JobCompleted"
								? body.id
								: (body.actualJobId ?? 0);
					return [e.type, e.at, e.accountId, e.leaseId, actual];
				});
			const pending = store.pendingJobs().map((job) => job.id);
			store.rebuild();
			observe("observation", {
				outcome,
				rows: financialRows(store),
				pending,
				assigned: store.assignedJob(job)?.leaseId ?? null,
				journal,
			});
		} catch (e) {
			observe("observation", e instanceof Error ? e.message : String(e));
		} finally {
			store.close();
		}
	},
	check(_h, t, expected) {
		return (
			differs("observation", observationLaw, t[0]?.value, expected) ?? pass
		);
	},
	calibrations: [
		{
			name: "transferring a completed Sandbox's assignment",
			law: observationLaw,
			history: { enumerated: 16 },
			corrupt: (trace) =>
				trace.map((e) => ({
					...e,
					value: { ...Object(e.value), assigned: "first" },
				})),
		},
	],
});

const clearedLaw =
	"only the last assignment version on a terminal owner can be cleared";
const clearCases = [
	"exact",
	"active host",
	"missing host",
	"different host",
	"old version",
	"different attempt",
	"competitor",
	"completed job",
] as const;
oracleProperty({
	id: "ci-assignment-clear-fence",
	owns: [
		"src/store.ts#LeaseStore.observe",
		"src/store.ts#LeaseStore.clearAssignedJob",
		"src/store.ts#LeaseStore.assignedJob",
	],
	law: {
		statement:
			"Every in-progress receipt renews the assignment version. A competing runner cannot take custody. Clearing requires the terminal owner, the exact job attempt and the latest version. Clearing and completion durably remove the marker once.",
		authority:
			"packages/internal/ci/README.md, Lease stores; packages/ci-gh-actions/src/hosted-relay.ts, verified reassignment",
		limits:
			"Two local runner holds and two GitHub observations followed by rebuild and clear.",
	},
	histories: clearCases,
	label: (h) => h,
	model(h) {
		const cleared = h === "exact" || h === "competitor";
		return {
			renewed: true,
			competition: h === "competitor" ? "job assigned to another runner" : null,
			cleared,
			retry: false,
			assigned: cleared || h === "completed job" ? null : "first",
			competitorJob: 0,
			completionCleared: h === "completed job" ? true : null,
			journal: cleared ? [[at, "example", "first", 7, 1, 1]] : [],
		};
	},
	driver(h, observe) {
		const store = recovered([
			host("first", { jobId: 6, state: "running" }),
			host("second", { jobId: 8, state: "running" }),
		]);
		try {
			store.observe(demand, earlier);
			const prior = store.assignedJob(demand);
			store.observe(demand, at);
			const latest = store.assignedJob(demand);
			if (!prior || !latest) throw new Error("missing assignment");
			const renewed =
				!!prior.version && !!latest.version && prior.version !== latest.version;
			let competition: string | null = null;
			if (h === "competitor") {
				try {
					store.observe({ ...demand, runnerName: "runner-second" }, at);
				} catch (e) {
					competition = e instanceof Error ? e.message : String(e);
				}
			}
			if (h !== "active host") store.settle("first", 99, 0, at);
			if (h === "different host") store.settle("second", 100, 0, at);
			let completionCleared: boolean | null = null;
			if (h === "completed job") {
				store.observe({ ...demand, action: "completed", runnerName: "" }, at);
				completionCleared = !store.assignedJob(demand);
			}
			store.rebuild();
			const actual =
				h === "different attempt" ? { ...demand, runAttempt: 2 } : demand;
			const id =
				h === "missing host"
					? "missing"
					: h === "different host"
						? "second"
						: "first";
			const clear = () =>
				store.clearAssignedJob(
					actual,
					id,
					h === "old version" ? prior.version : latest.version,
					at,
				);
			const cleared = clear();
			const retry = cleared ? clear() : false;
			const journal = store
				.events()
				.filter((e) => e.type === "ci.JobAssignmentCleared")
				.map((e) => {
					const job = JSON.parse(e.detail);
					return [
						e.at,
						e.accountId,
						e.leaseId,
						job.id,
						job.repositoryId,
						job.runAttempt,
					];
				});
			store.rebuild();
			observe("fence", {
				renewed,
				competition,
				cleared,
				retry,
				assigned: store.assignedJob(demand)?.leaseId ?? null,
				competitorJob: store.get("second")?.actualJobId,
				completionCleared,
				journal,
			});
		} catch (e) {
			observe("fence", e instanceof Error ? e.message : String(e));
		} finally {
			store.close();
		}
	},
	check(_h, t, expected) {
		return differs("fence", clearedLaw, t[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "accepting an obsolete version",
			law: clearedLaw,
			history: { enumerated: 4 },
			corrupt: (t) =>
				t.map((e) => ({ ...e, value: { ...Object(e.value), cleared: true } })),
		},
	],
});

const requeueLaw =
	"only the original workflow demand can replace a cancelled host";
const requeueCases = [
	"exact",
	"case-folded repository",
	"missing lease",
	"assigned",
	"dispatched",
	"uncertain",
	"completed",
	"workflow bridge",
	"Sandbox",
	"different job",
	"different run",
	"different attempt",
	"different repository ID",
	"different repository name",
	"different installation",
	"Kubernetes isolated",
	"Kubernetes missing account",
	"Kubernetes missing offer",
	"Kubernetes missing configuration",
] as const;
const operations = ["cancel", "abort"] as const;
oracleProperty({
	id: "ci-release-and-requeue",
	owns: [
		"src/store.ts#LeaseStore.cancelAndRequeue",
		"src/store.ts#LeaseStore.abortIsolatedAndRequeue",
		"src/store.ts#isOriginalCiWorkflowDemand",
		"src/store.ts#isUnassignedCiReservation",
	],
	law: {
		statement:
			"Only the original workflow job, run, attempt, repository and installation can replace a cancelled hold. An unassigned reservation can be cancelled. Isolated abort also accepts a recoverable Sandbox or box host. Successful requeue preserves the original deadline and occurs once.",
		authority:
			"packages/internal/ci/README.md, Lease stores; packages/ci-gh-actions/src/hosted-relay.ts, queuedDemand; packages/ci-gh-actions/src/isolated-worker/lease-reconciler.ts, requeueJob",
		limits:
			"One recovered workflow hold with no parent release evidence. Separate native-pipeline and parent-ledger histories exercise shared funding.",
	},
	histories: operations.flatMap((operation) =>
		requeueCases.map((scenario) => ({ operation, scenario })),
	),
	label: ({ operation, scenario }) => `${operation}: ${scenario}`,
	model({ operation, scenario }) {
		const allowed =
			operation === "cancel"
				? scenario.startsWith("Kubernetes") ||
					[
						"exact",
						"case-folded repository",
						"workflow bridge",
						"Sandbox",
						"Kubernetes isolated",
					].includes(scenario)
				: [
						"exact",
						"case-folded repository",
						"assigned",
						"dispatched",
						"uncertain",
						"Sandbox",
						"Kubernetes isolated",
					].includes(scenario);
		const initial =
			scenario === "completed"
				? "completed"
				: scenario === "dispatched"
					? "dispatched"
					: scenario === "uncertain"
						? "uncertain"
						: "reserved";
		return {
			state: allowed ? "cancelled" : initial,
			events: allowed ? ["ci.LeaseCancelled", "ci.JobQueued"] : [],
			pending: allowed ? [[7, 70, 1, 1, 1, "2026-12-01T00:00:05.000Z"]] : [],
		};
	},
	driver({ operation, scenario }, observe) {
		const original = host("first", {
			accountId:
				scenario === "Kubernetes missing account" ? "other" : "example",
			offerId: scenario === "Kubernetes missing offer" ? "other" : "github",
			provider: scenario.startsWith("Kubernetes")
				? "kubernetes"
				: scenario === "workflow bridge"
					? "github"
					: scenario === "Sandbox"
						? "vercel"
						: "hobo-box-worker",
			state:
				scenario === "completed"
					? "completed"
					: scenario === "dispatched"
						? "dispatched"
						: scenario === "uncertain"
							? "uncertain"
							: "reserved",
			actualJobId: scenario === "assigned" ? 7 : 0,
			queueDeadlineAt: "2026-12-01T00:00:05.000Z",
		});
		const requested = {
			...demand,
			action: "queued",
			runnerName: "",
			queueDeadlineAt: "2026-12-01T00:00:20.000Z",
		};
		switch (scenario) {
			case "different job":
				requested.id++;
				break;
			case "different run":
				requested.runId++;
				break;
			case "different attempt":
				requested.runAttempt++;
				break;
			case "different repository ID":
				requested.repositoryId++;
				break;
			case "different repository name":
				requested.repository = "example/other";
				break;
			case "different installation":
				requested.installationId++;
				break;
			case "case-folded repository":
				requested.repository = requested.repository.toUpperCase();
				break;
		}
		const store = recovered(
			[original],
			scenario !== "Kubernetes missing configuration",
			scenario.startsWith("Kubernetes"),
		);
		try {
			const initial = store.events().length;
			const release = () => {
				const id = scenario === "missing lease" ? "missing" : "first";
				if (operation === "abort")
					store.abortIsolatedAndRequeue(id, requested, at);
				else store.cancelAndRequeue(id, requested, at);
			};
			release();
			store.rebuild();
			release();
			observe("requeue", {
				state: store.get("first")?.state,
				events: store
					.events()
					.slice(initial)
					.map((e) => e.type),
				pending: store
					.pendingJobs()
					.map((j) => [
						j.id,
						j.runId,
						j.runAttempt,
						j.repositoryId,
						j.installationId,
						j.queueDeadlineAt,
					]),
			});
		} catch (e) {
			observe("requeue", e instanceof Error ? e.message : String(e));
		} finally {
			store.close();
		}
	},
	check(_h, t, expected) {
		return differs("requeue", requeueLaw, t[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "accepting a different job",
			law: requeueLaw,
			history: { enumerated: 9 },
			corrupt: (trace) =>
				trace.map((e) => ({
					...e,
					value: { ...Object(e.value), state: "cancelled" },
				})),
		},
	],
});
