import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clone, create, equals } from "@bufbuild/protobuf";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { githubCiProviders as oracleProviders } from "../../../providers/ci/runner-catalog/src/provider-contracts.js";
import configuration from "../data-models/fixtures/valid/configuration.json" with {
	type: "json",
};
import {
	AccountSchema,
	ConfigurationSchema,
	JobSchema,
	type Lease,
	LeaseSchema,
	SandboxAllowanceSchema,
	SandboxPricingSchema,
} from "../src/_generated/ci_pb.js";
import {
	ciReservationId,
	createCiSharedBudgetHooks,
} from "../src/shared-budget.js";
import { SqliteCiStore } from "../src/sqlite-store.js";
import {
	type LeaseProgress,
	LeaseStore,
	leaseFinancialIdentity,
} from "../src/store.js";
import {
	createBudgetStoreFixture,
	NOW,
	quoteLease,
} from "./fixtures/shared-budget-store.js";

const start = "2026-10-30T12:00:00Z";
const later = "2026-10-30T12:00:06Z";
const until = "2026-10-30T14:00:00Z";
const law = "execution progress preserves the approved reservation";
const histories = (["phase only", "stale phase"] as const).flatMap((edit) =>
	[false, true].map((sandbox) => ({ sandbox, edit })),
);

function fundedAccount(sandbox: boolean) {
	return create(AccountSchema, {
		id: "ci",
		budgetMicros: 10_000,
		maxRuntimeMinutes: 1,
		startupMinutes: 1,
		offers: [
			{
				id: "funded",
				provider: sandbox ? "vercel" : "github",
				providerAccountId: "team",
				backend: sandbox ? "sandbox" : "gh-actions",
				runsOn: sandbox ? "vercel-sandbox" : "ubuntu-24.04",
				enabled: true,
				bridgeAcknowledged: true,
				concurrency: 1,
				budgetMicros: 10_000,
				observedAt: start,
				validUntil: until,
				sourceUrl: "https://example.test/usage",
				priceMicrosPerMinute: sandbox ? 0 : 5,
				sandboxPricing: sandbox
					? create(SandboxPricingSchema, {
							vcpus: 1,
							memoryMb: 2048,
							cpuMicrosPerVcpuHour: 1,
							memoryMicrosPerGbHour: 1,
							creationMicros: 1,
							maxEgressBytes: 1,
							egressMicrosPerGb: 1,
							proxyMicrosPerGb: 1,
							proxyFixedMicros: 1,
							bootstrapFixedMicros: 1,
							networkHeadroomBytes: 1,
						})
					: undefined,
				sandboxAllowance: sandbox
					? create(SandboxAllowanceSchema, { creations: 1 })
					: undefined,
			},
		],
	});
}

oracleProperty({
	id: "ci-lease-transition-contract",
	owns: [
		"src/store.ts#leaseFinancialIdentity",
		"src/store.ts#LeaseStore.transition",
	],
	law: {
		statement:
			"Dispatch advances a reservation from its expected phase exactly once and records the first dispatch time. A stale phase leaves no event or changed lease after replay.",
		authority:
			"packages/internal/ci/data-models/README.md, Shared CI contracts; packages/internal/ci/README.md, Sandbox composite reservation and Event cursor",
		limits:
			"A real local SQLite reservation on GitHub or Vercel, advanced by a phase-only progress callback. Financial edits on that callback do not compile (test/lease-progress.type-tests.ts).",
	},
	histories,
	label: ({ sandbox, edit }) => `${sandbox ? "Sandbox" : "GitHub"}: ${edit}`,
	model({ edit }) {
		const allowed = edit === "phase only";
		return {
			outcome: allowed ? "applied" : "stale",
			events: Number(allowed),
			returned: true,
			immediate: true,
			replayed: true,
		};
	},
	async driver({ sandbox, edit }, observe) {
		const directory = mkdtempSync(join(tmpdir(), "hobo-transition-"));
		const path = join(directory, "leases.sqlite");
		const adapter = new SqliteCiStore(path, { providers: oracleProviders });
		const store = new LeaseStore(path, undefined, {
			providers: oracleProviders,
		});
		try {
			const account = fundedAccount(sandbox);
			const config = create(ConfigurationSchema, configuration);
			const binding = config.connections[0];
			if (!binding) throw new Error("missing repository binding");
			binding.accountId = account.id;
			config.accounts = [account];
			await adapter.configure(config, 0, start);
			const job = create(JobSchema, {
				id: 1,
				runId: 10,
				runAttempt: 1,
				action: "queued",
				repository: binding.repository,
				repositoryId: binding.repositoryId,
				installationId: binding.installationId,
				isolatedRequired: sandbox,
			});
			const held = await adapter.reserve(account, job, start);
			if (!held || (sandbox && held.sandboxReservedAllowance?.creations !== 1))
				throw new Error("fixture did not reserve approved resources");
			const expected = clone(LeaseSchema, held);
			if (edit === "phase only") {
				expected.state = "dispatching";
				expected.dispatchingAt = later;
			}
			const event = "ci.DispatchRequested";
			const returned = store.transition(
				held.id,
				[edit === "stale phase" ? "running" : "reserved"],
				(lease) => {
					lease.state = "dispatching";
				},
				event,
				later,
			);
			const outcome = returned ? "applied" : "stale";
			const matches = (lease: Lease | undefined) =>
				!!lease && equals(LeaseSchema, lease, expected);
			const immediate = matches(store.get(held.id));
			store.rebuild();
			observe("transition", {
				outcome,
				events: store.events().filter((e) => e.type === event).length,
				returned:
					edit === "phase only" ? matches(returned) : returned === undefined,
				immediate,
				replayed: matches(store.get(held.id)),
			});
		} catch (error) {
			observe(
				"transition",
				error instanceof Error ? error.message : String(error),
			);
		} finally {
			store.close();
			adapter.close();
			rmSync(directory, { recursive: true, force: true });
		}
	},
	check(_history, trace, expected) {
		return differs("transition", law, trace[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "a stale dispatch applies",
			law,
			history: { enumerated: 2 },
			corrupt: (trace) =>
				trace.map((entry) => ({
					...entry,
					value: { ...Object(entry.value), outcome: "applied" },
				})),
		},
	],
});

const claimLaw =
	"every execution transition reports the liability of its own queued work";
const operations = [
	"dispatch",
	"lose acknowledgment",
	"lose acknowledgment with parent disconnected",
	"dispatch with parent disconnected",
] as const;
const claimHistories = (["workflow", "pipeline"] as const).flatMap((request) =>
	operations.map((operation) => ({ request, operation })),
);

oracleProperty({
	id: "ci-lease-transition-parent",
	owns: ["src/store.ts#LeaseStore.transition"],
	law: {
		statement:
			"Starting funded work claims its original parent hold with the queue age of that exact job attempt or pipeline. Reporting ambiguity records uncertainty without claiming work or setting a dispatch timestamp. A disconnected process can record ambiguity locally; it cannot start funded work.",
		authority:
			"docs/design/shared-budget-policy.md, Admission and execution (steps 2–5); packages/internal/ci/README.md, Event cursor",
		limits:
			"A conservative common policy on a GitHub offer, a six-second wait, an actual independent SQLite parent ledger, and, on disconnect, a second CI store on the same database without a financial binding.",
	},
	histories: claimHistories,
	label: ({ request, operation }) => `${request}, ${operation}`,
	model({ operation }) {
		const dispatch = operation.startsWith("dispatch");
		const connected = !operation.endsWith("disconnected");
		const claimed = dispatch && connected;
		const persisted = !(dispatch && !connected);
		return {
			status: persisted ? "recorded" : "parent unavailable",
			claims: claimed ? [6000] : [],
			financial: !dispatch && connected ? "uncertain" : "held",
			claimed,
			state: dispatch ? (persisted ? "dispatching" : "reserved") : "uncertain",
			dispatchedAt: claimed ? later : "",
			events: Number(persisted),
		};
	},
	driver({ request, operation }, observe) {
		const cleanup: (() => void)[] = [];
		try {
			const { account, config, pipeline, directory, parent } =
				createBudgetStoreFixture(cleanup);
			const published = create(ConfigurationSchema, configuration);
			const binding = published.connections[0];
			if (!binding) throw new Error("missing repository binding");
			binding.accountId = account.id;
			config.connections = [binding];
			const claims: (number | null)[] = [];
			let clock = NOW;
			const hooks = createCiSharedBudgetHooks({
				authority: parent,
				quoteLease,
				now: () => clock,
			});
			const path = join(directory, "ci.sqlite");
			const store = new LeaseStore(path, undefined, {
				providers: oracleProviders,
				sharedBudget: {
					...hooks,
					claim(lease, measurements) {
						claims.push(
							measurements?.find(
								(m) => m.key === "ci.queue.duration" && m.unit === "ms",
							)?.value ?? null,
						);
						return hooks.claim(lease, measurements);
					},
				},
			});
			cleanup.push(() => store.close());
			store.configure(config, 0, NOW);
			const job = create(JobSchema, {
				id: 52,
				runId: 37,
				runAttempt: 1,
				repositoryId: binding.repositoryId,
				repository: binding.repository,
				installationId: binding.installationId,
				action: "queued",
			});
			const lease =
				request === "pipeline"
					? store.reservePipeline(account, pipeline, ["native"], NOW)
					: store.reserve(account, job, NOW);
			if (!lease) throw new Error("missing financial hold");
			clock = later;
			const actor = operation.endsWith("disconnected")
				? new LeaseStore(path, undefined, { providers: oracleProviders })
				: store;
			if (actor !== store) cleanup.push(() => actor.close());
			const dispatch = operation.startsWith("dispatch");
			const event = dispatch ? "ci.DispatchRequested" : "ci.DispatchUncertain";
			let status = "unchanged";
			try {
				const result = actor.transition(
					lease.id,
					["reserved"],
					(entry) => {
						entry.state = dispatch ? "dispatching" : "uncertain";
					},
					event,
					later,
				);
				if (result) status = "recorded";
			} catch (error) {
				if (
					!(error instanceof Error) ||
					error.message !== "shared CI budget authority unavailable"
				)
					throw error;
				status = "parent unavailable";
			}
			store.rebuild();
			const recorded = store.get(lease.id);
			const receipt = parent.lookup(ciReservationId(lease));
			observe("handoff", {
				status,
				claims,
				financial: receipt?.status,
				claimed: !!receipt?.executionDigest,
				state: recorded?.state,
				dispatchedAt: recorded?.dispatchingAt,
				events: store.events().filter((e) => e.type === event).length,
			});
		} catch (error) {
			observe(
				"handoff",
				error instanceof Error ? error.message : String(error),
			);
		} finally {
			for (const close of cleanup.reverse()) close();
		}
	},
	check(_h, trace, expected) {
		return differs("handoff", claimLaw, trace[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "claim resets a workflow queue clock",
			law: claimLaw,
			history: { enumerated: 0 },
			corrupt: (trace) =>
				trace.map((e) => ({
					...e,
					value: { ...Object(e.value), claims: [0] },
				})),
		},
	],
});

const settlementLaw = "a progress event cannot revise settled usage";
const receiptEdits = {
	"record provider metadata": (lease: LeaseProgress) => {
		lease.runnerDeletionConfirmed = true;
	},
	"backdate usage before provider snapshot": (lease: LeaseProgress) => {
		lease.usageCompletedAt = start;
	},
	"reopen the invoiced reservation": (lease: LeaseProgress) => {
		lease.state = "cancelled";
	},
};
type ReceiptEdit = keyof typeof receiptEdits;
oracleProperty({
	id: "ci-recorded-usage-is-final",
	owns: [
		"src/store.ts#LeaseStore.transition",
		"src/store.ts#leaseFinancialIdentity",
	],
	law: {
		statement:
			"An ordinary progress update cannot backdate or reopen posted usage. A later job must still pay for capacity after the recorded charge; unrelated provider bookkeeping may complete.",
		authority:
			"docs/design/shared-budget-policy.md, Admission and execution (steps 5–7); packages/internal/ci/README.md, Apply routing and budgets",
		limits:
			"An account with a ten-microdollar budget and one GitHub offer. The first job costs ten micros and exhausts it. Each proposed update is made through the public lease callback and replayed before admitting a second job. Edits to posted charges do not compile (test/lease-progress.type-tests.ts).",
	},

	histories: Object.keys(receiptEdits) as ReceiptEdit[],
	model(edit) {
		const allowed = edit === "record provider metadata";
		return {
			recorded: allowed,
			receipt: true,
			replay: true,
			secondFunded: false,
			events: Number(allowed),
		};
	},
	driver(edit, observe) {
		const store = new LeaseStore(":memory:", undefined, {
			providers: oracleProviders,
		});
		try {
			const account = fundedAccount(false);
			account.budgetMicros = 10;
			account.usageObservedAt = start;
			const job = create(JobSchema, {
				id: 1,
				runId: 9,
				runAttempt: 1,
				repositoryId: 1,
				installationId: 1,
				repository: "acme/repo",
				action: "queued",
			});
			const held = store.reserve(account, job, start);
			if (!held) throw new Error("missing first reservation");
			const receipt = store.settle(held.id, 27, 2, later);
			if (receipt?.paidMicros !== 10)
				throw new Error("missing ten-micro charge");
			const allowed = edit === "record provider metadata";
			const expected = clone(LeaseSchema, receipt);
			if (allowed) expected.runnerDeletionConfirmed = true;
			let recorded = false;
			const event = "ci.RunnerMetadataObserved";
			try {
				recorded = !!store.transition(
					held.id,
					["completed"],
					receiptEdits[edit],
					event,
					later,
				);
			} catch (error) {
				if (
					!(error instanceof Error) ||
					error.message !== "lease financial identity is immutable"
				)
					throw error;
			}
			const matches = () => {
				const lease = store.get(held.id);
				return !!lease && equals(LeaseSchema, lease, expected);
			};
			const matchesImmediately = matches();
			store.rebuild();
			observe("receipt", {
				recorded,
				receipt: matchesImmediately,
				replay: matches(),
				secondFunded: !!store.reserve(account, { ...job, id: 2 }, later),
				events: store.events().filter((e) => e.type === event).length,
			});
		} catch (error) {
			observe(
				"receipt",
				error instanceof Error ? error.message : String(error),
			);
		} finally {
			store.close();
		}
	},
	check(_h, trace, expected) {
		return differs("receipt", settlementLaw, trace[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "reopening an invoice funds a second job",
			law: settlementLaw,
			history: { enumerated: 2 },
			corrupt: (trace) =>
				trace.map((e) => ({
					...e,
					value: { ...Object(e.value), recorded: true, secondFunded: true },
				})),
		},
	],
});

const retirementLaw = "retiring a bound runner cannot claim new capacity";
const retirements = (["running", "uncertain"] as const).flatMap((phase) =>
	[false, true].flatMap((swapSession) =>
		[false, true].map((offline) => ({
			phase,
			swapSession,
			offline,
			early: false,
		})),
	),
);
retirements.push({
	phase: "running",
	swapSession: false,
	offline: false,
	early: true,
});
const retirementCreatedAt = "2026-10-30T12:00:00.000000002Z";
const beforeRetirementCreatedAt = "2026-10-30T12:00:00.000000001Z";
oracleProperty({
	id: "ci-isolated-lease-retirement",
	owns: ["src/store.ts#LeaseStore.transition"],
	law: {
		statement:
			"A claimed worker can retire its existing session after admission expires, even while the funding authority is unavailable. Stopping that exact session neither claims money again nor releases its liability. The retirement exception cannot switch the provider session.",
		authority:
			"packages/internal/ci/README.md, isolated-retirement transition; docs/design/shared-budget-policy.md, Admission and execution (steps 4–6)",
		limits:
			"A genuine zero-price hobo-box-worker allocation with a real parent. Acknowledged and uncertain sessions retire through the SQLite adapter while funding is current or after the deadline during an authority outage.",
	},
	histories: retirements,
	label: ({ phase, swapSession, offline, early }) =>
		`${phase}, ${early ? "one nanosecond before reservation" : offline ? "expired and offline" : "funded and online"}, ${swapSession ? "another session" : "original session"}`,
	model({ swapSession, phase, early }) {
		const refused = swapSession || early;
		return {
			stage: refused ? "running" : "stopped",
			ended: !refused,
			phase,
			session: "session-A",
			financiallyUnchanged: true,
			extraParentCalls: 0,
			events: refused ? 0 : 3,
		};
	},
	async driver({ phase, swapSession, offline, early }, observe) {
		const cleanup: (() => void)[] = [];
		try {
			const { account, config, parent, directory } =
				createBudgetStoreFixture(cleanup);
			const offer = account.offers[0];
			if (!offer) throw new Error("missing offer");
			Object.assign(offer, {
				provider: "hobo-box-worker",
				backend: "isolated-container",
				runsOn: "hobo-isolated-worker",
				priceMicrosPerMinute: 0,
				budgetMicros: 0,
			});
			const published = create(ConfigurationSchema, configuration);
			const binding = published.connections[0];
			if (!binding) throw new Error("missing repository binding");
			config.connections = [
				{
					...binding,
					accountId: account.id,
					isolatedOnly: true,
					acceptAllMatchingRepositoryJobs: true,
					publicRepositoryAcknowledged: true,
					bridgeWorkflow: "",
					bridgeRef: "",
					bridgeSha: "",
					dispatcherActorId: 0,
					allowedEvents: [],
					allowedRefs: [],
				},
			];
			const hooks = createCiSharedBudgetHooks({
				authority: parent,
				quoteLease,
				now: () => NOW,
			});
			let outOfService = false;
			let extraParentCalls = 0;
			function available() {
				if (outOfService) {
					extraParentCalls++;
					throw new Error("parent is offline");
				}
			}
			const path = join(directory, "ci.sqlite");
			const store = new SqliteCiStore(path, {
				providers: oracleProviders,
				sharedBudget: {
					...hooks,
					claim(entry, measurements) {
						available();
						return hooks.claim(entry, measurements);
					},
					uncertain(entry) {
						available();
						return hooks.uncertain(entry);
					},
				},
			});
			cleanup.push(() => store.close());
			await store.configure(config, 0, NOW);
			const job = create(JobSchema, {
				id: 1,
				runId: 2,
				runAttempt: 1,
				repository: binding.repository,
				repositoryId: binding.repositoryId,
				installationId: binding.installationId,
				action: "queued",
				isolatedRequired: true,
				queueDeadlineAt: later,
			});
			const held = await store.reserve(account, job, retirementCreatedAt);
			if (!held) throw new Error("missing isolated reservation");
			await store.transition(
				held.id,
				["reserved"],
				(entry) => {
					entry.state = "running";
					entry.sandboxStage = "running";
					entry.sandboxSessionId = "session-A";
					entry.sandboxName = `hobo-${entry.id}`;
				},
				"ci.RunnerStarted",
				retirementCreatedAt,
			);
			if (phase === "uncertain")
				await store.transition(
					held.id,
					["running"],
					(entry) => {
						entry.state = "uncertain";
					},
					"ci.DispatchUncertain",
					retirementCreatedAt,
				);
			const id = ciReservationId(held);
			const receipt = parent.lookup(id);
			outOfService = offline;
			const at = early
				? beforeRetirementCreatedAt
				: offline
					? later
					: retirementCreatedAt;
			const events = [
				"ci.SandboxStopRequested",
				"ci.SandboxStopped",
				"ci.SandboxRemoved",
			] as const;
			try {
				await store.transition(
					held.id,
					[phase],
					(entry) => {
						entry.sandboxStage = "stopping";
						if (swapSession) entry.sandboxSessionId = "session-B";
					},
					events[0],
					at,
				);
				await store.transition(
					held.id,
					[phase],
					(entry) => {
						entry.sandboxStage = "stopped";
					},
					events[1],
					at,
				);
				await store.transition(
					held.id,
					[phase],
					(entry) => {
						entry.usageCompletedAt = at;
					},
					events[2],
					at,
				);
			} catch (error) {
				if (
					(!swapSession && !early) ||
					!(error instanceof Error) ||
					!(
						error.message.includes("retirement") ||
						error.message.includes("revoked") ||
						error.message === "parent is offline"
					)
				)
					throw error;
			}
			const saved = await store.get(held.id);
			observe("retire", {
				stage: saved?.sandboxStage,
				ended: saved?.usageCompletedAt === at,
				phase: saved?.state,
				session: saved?.sandboxSessionId,
				financiallyUnchanged:
					JSON.stringify(parent.lookup(id)) === JSON.stringify(receipt),
				extraParentCalls,
				events: (await store.events()).filter((e) =>
					events.some((type) => type === e.type),
				).length,
			});
		} catch (error) {
			observe("retire", error instanceof Error ? error.message : String(error));
		} finally {
			for (const close of cleanup.reverse()) close();
		}
	},
	check(_h, trace, expected) {
		return differs("retire", retirementLaw, trace[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "aborts valid handoff when parent is offline",
			law: retirementLaw,
			history: { enumerated: 0 },
			corrupt: (trace) =>
				trace.map((e) => ({
					...e,
					value: { ...Object(e.value), stage: "running" },
				})),
		},
	],
});

const buckets = [
	"cpuVcpuMs",
	"memoryMbMs",
	"egressBytes",
	"creations",
	"proxyBytes",
	"proxySessions",
	"proxyControlCalls",
] as const;
const bucketLaw =
	"a posted free resource cannot be transferred between allowance buckets";
oracleProperty({
	id: "ci-posted-sandbox-credit-identity",
	owns: ["src/store.ts#leaseFinancialIdentity"],
	law: {
		statement:
			"Two posted leases have the same financial identity after metadata-only changes. Editing any one of the seven native resource counters changes that identity independently.",
		authority:
			"packages/internal/ci/README.md, verified remaining CPU, memory, network, creation and proxy allowances; packages/internal/ci/data-models/ci.proto, SandboxAllowance",
		limits:
			"A serialized settled Vercel lease passed to the identity check shared by the SQLite and cache adapters. The native settlement and later update are additionally exercised by the relay store contract.",
	},
	histories: ["metadata", ...buckets] as const,
	model: (change) => change === "metadata",
	driver(change, observe) {
		const receipt = create(LeaseSchema, {
			id: "sandbox-operation",
			state: "completed",
			offerId: "sandbox",
			provider: "vercel",
			providerAccountId: "team",
			paidMicros: 5,
			usageCompletedAt: later,
			settledAt: later,
			sandboxUsedAllowance: {
				cpuVcpuMs: 450,
				memoryMbMs: 1024,
				egressBytes: 16,
				creations: 1,
				proxyBytes: 32,
				proxySessions: 2,
				proxyControlCalls: 9,
			},
		});
		const copy = clone(LeaseSchema, receipt);
		if (change === "metadata") copy.runnerDeletionConfirmed = true;
		else {
			if (!copy.sandboxUsedAllowance)
				throw new Error("missing posted allowance");
			copy.sandboxUsedAllowance[change]--;
		}
		observe(
			"same financial identity",
			leaseFinancialIdentity(receipt) === leaseFinancialIdentity(copy),
		);
	},
	check(_, trace, expected) {
		return (
			differs(
				"same financial identity",
				bucketLaw,
				trace[0]?.value,
				expected,
			) ?? pass
		);
	},
	calibrations: [
		{
			name: "accepts a reduced CPU receipt",
			law: bucketLaw,
			history: { enumerated: 1 },
			corrupt: (trace) => trace.map((e) => ({ ...e, value: true })),
		},
	],
});
