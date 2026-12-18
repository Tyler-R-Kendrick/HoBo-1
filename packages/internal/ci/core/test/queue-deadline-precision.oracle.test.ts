import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { create, fromJsonString, toJsonString } from "@bufbuild/protobuf";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { githubCiProviders as oracleProviders } from "../../../providers/ci/runner-catalog/src/provider-contracts.js";
import {
	CiEventSchema,
	ConfigurationSchema,
	JobSchema,
} from "../src/_generated/ci_pb.js";
import {
	ciReservationId,
	createCiSharedBudgetHooks,
} from "../src/shared-budget.js";
import { LeaseStore } from "../src/store.js";
import {
	createBudgetStoreFixture,
	NOW,
	quoteLease,
} from "./fixtures/shared-budget-store.js";

const source = fromJsonString(
	ConfigurationSchema,
	readFileSync(
		new URL(
			"../data-models/fixtures/valid/configuration.json",
			import.meta.url,
		),
		"utf8",
	),
).connections[0];
if (!source) throw new Error("missing reference connection");
const binding = { ...source, accountId: "ci" };
const first = "2026-10-30T12:00:00.000000005Z";
const moments = [
	"one nanosecond before",
	"at expiry",
	"one nanosecond after",
] as const;
const paths = [
	"workflow reservation",
	"workflow dispatch",
	"pipeline claim",
	"pipeline launch",
] as const;
const histories = paths.flatMap((path) =>
	moments.map((moment) => ({ path, moment })),
);
const law = "the earliest queue cutoff retains the supplied instant";
const explicit = "2026-10-30T13:01:00.000000003+01:00";
const stamp = (nanos: number) =>
	`2026-10-30T12:01:00.${String(nanos).padStart(9, "0")}Z`;
oracleProperty({
	id: "precise-held-queue-deadline",
	owns: [
		"src/store.ts#pinCiQueueDeadline",
		"src/store.ts#ciQueueDeadlineAt",
		"src/store.ts#earliestCiReceipt",
		"src/store.ts#earlierQueueInstant",
		"src/store.ts#ciQueueDeadlineOpen",
		"src/store.ts#earlierQueueInstant",
		"src/store.ts#LeaseStore.authorizeHeldEffect",
		"src/store.ts#LeaseStore.authorizePipelineStart",
		"src/usage-time.ts#shiftCiUsageInstant",
	],
	law: {
		statement:
			"A queued workflow or pipeline may spend its held funds until the earliest authored or policy deadline. At that instant new work stops. Replayed receipts preserve the original time, and refusal leaves the parent hold intact.",
		authority:
			"docs/design/shared-budget-policy.md, ci.queue.duration and effect admission; packages/internal/ci/README.md, routing and budgets",
		limits:
			"A fully funded two-minute job, independent SQLite CI and parent journals, a one-minute queue policy, a tighter explicit workflow deadline and observations a nanosecond apart.",
	},
	histories,
	label: ({ path, moment }) => `${path}, ${moment}`,
	model({ path, moment }) {
		const allowed = moment === "one nanosecond before";
		const hadHold = path !== "workflow reservation" || allowed;
		const isWorkflow = path.startsWith("workflow");
		return {
			allowed,
			deadline: hadHold ? stamp(isWorkflow ? 3 : 5) : "",
			state: !hadHold
				? ""
				: path === "pipeline launch" && !allowed
					? "cancelled"
					: allowed &&
							path !== "workflow reservation" &&
							path !== "pipeline launch"
						? isWorkflow
							? "dispatching"
							: "running"
						: "reserved",
			parentHeld: hadHold ? 200 : 0,
			claimed: allowed && path !== "workflow reservation",
		};
	},
	driver({ path, moment }, observe) {
		const cleanup: (() => void)[] = [];
		try {
			const { config, account, pipeline, parent } =
				createBudgetStoreFixture(cleanup);
			config.connections = [binding];
			let clock = first;
			const store = new LeaseStore(":memory:", undefined, {
				providers: oracleProviders,
				sharedBudget: createCiSharedBudgetHooks({
					authority: parent,
					quoteLease,
					now: () => clock,
				}),
			});
			cleanup.push(() => store.close());
			store.configure(config, 0, NOW);
			const job = create(JobSchema, {
				id: 7,
				runId: 5,
				runAttempt: 1,
				repository: binding.repository,
				repositoryId: binding.repositoryId,
				installationId: binding.installationId,
				action: "queued",
				queueDeadlineAt: explicit,
			});
			store.queue(job, first);
			const isWorkflow = path.startsWith("workflow");
			const cutoff = isWorkflow ? 3 : 5;
			const at = stamp(cutoff + moments.indexOf(moment) - 1);
			if (path === "workflow reservation") clock = at;
			const lease = isWorkflow
				? store.reserve(account, job, clock)
				: store.reservePipeline(account, pipeline, ["native"], clock);
			store.rebuild();
			clock = at;
			let allowed = false;
			if (lease) {
				if (path === "workflow reservation") allowed = true;
				else if (path === "pipeline launch")
					allowed = store.authorizePipelineStart(
						lease.id,
						account,
						pipeline,
						at,
					);
				else {
					try {
						allowed = !!store.transition(
							lease.id,
							["reserved"],
							(l) => {
								l.state = isWorkflow ? "dispatching" : "running";
							},
							"ci.FundingChecked",
							at,
						);
					} catch (error) {
						if (
							!(error instanceof Error) ||
							error.message !==
								"durable policy revoked lease execution: queue deadline expired"
						)
							throw error;
					}
				}
			}
			const saved = lease && store.get(lease.id);
			const receipt = lease && parent.lookup(ciReservationId(lease));
			observe("admission", {
				allowed,
				deadline: saved?.queueDeadlineAt ?? "",
				state: saved?.state ?? "",
				parentHeld: parent.read(clock).reservedMicros,
				claimed: !!receipt?.executionDigest,
			});
		} catch (error) {
			observe("admission", {
				error: error instanceof Error ? error.message : String(error),
			});
		} finally {
			for (const close of cleanup.reverse()) close();
		}
	},
	check: (_h, trace, expected) =>
		differs("admission", law, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "round the hold down to the previous millisecond",
			law,
			history: { enumerated: 0 },
			corrupt: (trace) =>
				trace.map((e) => ({
					...e,
					value: { ...Object(e.value), allowed: false },
				})),
		},
	],
});

const intakeCases = {
	"no time budget": "",
	"authored deadline only": stamp(3),
	"later authored deadline": stamp(5),
	"future receipt then redelivery": stamp(5),
	"earlier receipt before redelivery": stamp(3),
	"invalid received time": "invalid queue receipt time",
	"invalid authored deadline": "invalid queue deadline",
	"date without an expiry time": "invalid queue deadline",
	"invalid recovered time": "invalid queue receipt time",
	"unrepresentable duration": "unsafe queue deadline",
} as const;
const intakeLaw = "queue receipts pin a usable absolute cutoff";
oracleProperty({
	id: "queue-intake-cutoff",
	owns: [
		"src/store.ts#earliestCiReceipt",
		"src/store.ts#earlierQueueInstant",
		"src/store.ts#ciQueueDeadlineAt",
		"src/store.ts#pinCiQueueDeadline",
		"src/usage-time.ts#shiftCiUsageInstant",
	],
	law: {
		statement:
			"An optional queue cutoff uses the earliest observed demand or authored limit. Invalid persisted receipts, malformed limits and a duration outside the supported clock cannot authorize new demand.",
		authority:
			"packages/internal/ci/README.md, durable queue admission and bounded execution",
		limits:
			"One configured account or an unbound job, against an actual SQLite queue. Recovered out-of-order and unreadable queue receipts are seeded in the journal.",
	},
	histories: Object.entries(intakeCases).map(([scenario, expected]) => ({
		scenario,
		expected,
	})),
	label: ({ scenario }) => scenario,
	model: ({ expected }) => expected,
	driver({ scenario }, observe) {
		const cleanup: (() => void)[] = [];
		try {
			const { account } = createBudgetStoreFixture(cleanup);
			const db = new DatabaseSync(":memory:");
			const store = new LeaseStore(":memory:", db, {
				providers: oracleProviders,
			});
			cleanup.push(() => store.close());
			const authoredDeadlines = new Map([
				["invalid authored deadline", "malformed"],
				["date without an expiry time", "2026-10-30"],
				["authored deadline only", explicit],
				["later authored deadline", stamp(6)],
			]);
			const job = create(JobSchema, {
				id: 3,
				repositoryId: 7,
				runAttempt: 1,
				queueDeadlineAt: authoredDeadlines.get(scenario) ?? "",
			});
			const recordedTimes = new Map([
				["future receipt then redelivery", "2026-10-30T12:00:00.000000009Z"],
				[
					"earlier receipt before redelivery",
					"2026-10-30T13:00:00.000000003+01:00",
				],
				["invalid recovered time", "malformed"],
			]);
			const recordedAt = recordedTimes.get(scenario);
			if (recordedAt) {
				const event = create(CiEventSchema, {
					type: "ci.JobQueued",
					at: recordedAt,
					detail: toJsonString(JobSchema, job),
				});
				db.prepare("INSERT INTO events(body) VALUES (?)").run(
					toJsonString(CiEventSchema, event),
				);
			}
			if (scenario === "unrepresentable duration" && account.budgetPolicy) {
				account.budgetPolicy.constraints = [
					{
						key: "ci.queue.duration",
						workload: "ci",
						unit: "ms",
						maximum: Number.MAX_SAFE_INTEGER,
					},
				];
			}
			const accountForJob =
				scenario === "no time budget" || scenario === "authored deadline only"
					? undefined
					: account;
			const result = store.queueHistory(
				job,
				scenario === "invalid received time" ? "bad timestamp" : first,
				accountForJob,
			);
			observe("cutoff", result.demand.queueDeadlineAt);
		} catch (error) {
			observe("cutoff", error instanceof Error ? error.message : String(error));
		} finally {
			for (const close of cleanup.reverse()) close();
		}
	},
	check: (_history, trace, expected) =>
		differs("cutoff", intakeLaw, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "a later receipt extends the original hold",
			law: intakeLaw,
			history: { enumerated: 3 },
			corrupt: (trace) => trace.map((entry) => ({ ...entry, value: stamp(9) })),
		},
	],
});
