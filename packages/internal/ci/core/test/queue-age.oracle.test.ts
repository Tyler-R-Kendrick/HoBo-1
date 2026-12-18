import { create } from "@bufbuild/protobuf";
import {
	BudgetAdmissionDeniedError,
	BudgetReservationSchema,
} from "@hobo/economics-broker";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { githubCiProviders as oracleProviders } from "../../../providers/ci/runner-catalog/src/provider-contracts.js";
import {
	AccountSchema,
	JobSchema,
	PipelineSchema,
} from "../src/_generated/ci_pb.js";
import type { CiSharedBudgetHooks } from "../src/shared-budget.js";
import { LeaseStore } from "../src/store.js";

const limit = 5000;
const start = 10000;
const stamp = (ms: number) =>
	new Date(Date.UTC(2026, 10, 1) + ms).toISOString();
const siblings = ["repository", "job", "attempt"] as const;
const law = "queue age follows one GitHub job attempt";
const histories = siblings.flatMap((sibling) =>
	[2, limit - 1, limit].map((delay) => ({ sibling, delay })),
);

function fundedAccount() {
	return create(AccountSchema, {
		id: "ci",
		maxRuntimeMinutes: 1,
		startupMinutes: 1,
		budgetMicros: 1000,
		budgetPolicy: {
			schemaVersion: "hobo.budget-policy/v1",
			tenantId: "tenant",
			budgetId: "ci",
			periodId: "month",
			revision: "r1",
			workloads: ["ci"],
			currency: "USD",
			limitMicros: 1000,
			objective: "min-cost",
			enforcement: "conservative",
			periodKind: "manual",
			constraints: [
				{
					key: "ci.queue.duration",
					workload: "ci",
					unit: "ms",
					maximum: limit,
				},
			],
		},
		offers: [
			{
				id: "runner",
				provider: "github",
				providerAccountId: "payer",
				backend: "gh-actions",
				runsOn: "ubuntu-24.04",
				enabled: true,
				bridgeAcknowledged: true,
				concurrency: 4,
				priceMicrosPerMinute: 1,
				budgetMicros: 1000,
				observedAt: stamp(0),
				validUntil: stamp(3_600_000),
				sourceUrl: "https://example.test/runner",
			},
		],
	});
}

oracleProperty({
	id: "ci-requeued-demand-age",
	owns: [
		"src/store.ts#LeaseStore.queueHistory",
		"src/store.ts#LeaseStore.cancelAndRequeue",
	],
	law: {
		statement:
			"A new request has zero queue age. Requeue and replay preserve the age since the first reservation of that repository, job and attempt. The parent receives elapsed milliseconds until the exclusive deadline.",
		authority:
			"docs/design/shared-budget-policy.md, Admission; packages/internal/ci/README.md, Apply routing and budgets",
		limits:
			"SQLite workflow-job admission. One older reservation differs on exactly one job identity field. The parent records the CI queue-duration measurement and enforces its declared limit.",
	},
	histories,
	label: ({ sibling, delay }) => `other ${sibling}, retry after ${delay} ms`,
	model({ delay }) {
		const admitted = delay < limit;
		return { ages: admitted ? [0, 0, delay] : [0, 0], admitted };
	},
	driver({ sibling, delay }, observe) {
		const ages: number[] = [];
		const unexpected = (): never => {
			throw new Error("unexpected parent operation");
		};
		const parent: CiSharedBudgetHooks = {
			reserve(_, measurements) {
				const age = measurements?.find(
					(metric) =>
						metric.key === "ci.queue.duration" && metric.unit === "ms",
				)?.value;
				if (age === undefined) throw new Error("missing queue duration");
				ages.push(age);
				if (!Number.isFinite(age) || age > limit)
					throw new BudgetAdmissionDeniedError(
						"policy.denied",
						"queue age exceeds parent limit",
					);
				return create(BudgetReservationSchema, { status: "reserved" });
			},
			claim: unexpected,
			uncertain: unexpected,
			settle: unexpected,
			releaseUnused: unexpected,
		};
		const store = new LeaseStore(":memory:", undefined, {
			providers: oracleProviders,
			sharedBudget: parent,
		});
		try {
			const account = fundedAccount();
			const job = create(JobSchema, {
				repository: "acme/first",
				repositoryId: 10,
				id: 20,
				runAttempt: 2,
				runId: 30,
				installationId: 40,
			});
			const neighbor = { ...job };
			if (sibling === "repository") {
				neighbor.repository = "acme/second";
				neighbor.repositoryId++;
			} else if (sibling === "job") neighbor.id++;
			else neighbor.runAttempt--;
			const previous = store.reserve(account, neighbor, stamp(0));
			const original = store.reserve(account, job, stamp(start));
			if (!previous || !original) {
				observe("admission", { ages, admitted: false });
				return;
			}
			store.cancelAndRequeue(original.id, job, stamp(start + 1));
			store.rebuild();
			const retry = store.reserve(account, job, stamp(start + delay));
			observe("admission", { ages, admitted: retry !== undefined });
		} finally {
			store.close();
		}
	},
	check(_, trace, expected) {
		return differs("admission", law, trace[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "requeue resets the first reservation clock",
			law,
			history: { enumerated: 0 },
			corrupt: (trace) =>
				trace.map((entry) => ({
					...entry,
					value: { ages: [0, 0, 1], admitted: true },
				})),
		},
	],
});

const pipelineLaw = "a pipeline retry inherits only its own queue age";
oracleProperty({
	id: "ci-pipeline-queue-age",
	owns: ["src/store.ts#LeaseStore.pipelineQueueDurationMs"],
	law: {
		statement:
			"The parent claim uses elapsed time from the first matching reservation. A different account or pipeline does not age the claim.",
		authority:
			"docs/design/shared-budget-policy.md, CI-local constraints and admission",
		limits:
			"One canceled native reservation and one independently funded neighbor before retry and replay.",
	},
	histories: ["account", "pipeline"] as const,
	model: () => ({ authorized: true, ages: [20] }),
	driver(sibling, observe) {
		const ages: number[] = [];
		const unexpected = (): never => {
			throw new Error("unexpected parent operation");
		};
		const parent: CiSharedBudgetHooks = {
			reserve: () => create(BudgetReservationSchema, { status: "reserved" }),
			claim(_lease, measurements) {
				const age = measurements?.find(
					(metric) => metric.key === "ci.queue.duration",
				);
				if (!age) throw new Error("missing pipeline queue age");
				ages.push(age.value);
				return create(BudgetReservationSchema, { status: "held" });
			},
			settle: unexpected,
			releaseUnused: unexpected,
			uncertain: unexpected,
		};
		const store = new LeaseStore(":memory:", undefined, {
			providers: oracleProviders,
			sharedBudget: parent,
		});
		try {
			const account = fundedAccount();
			const pipeline = create(PipelineSchema, {
				id: "build",
				accountId: account.id,
				timeoutSeconds: 30,
				steps: [{ id: "compile", argv: ["true"] }],
			});
			const other =
				sibling === "account" ? { ...account, id: "other" } : account;
			for (const [owner, request, at] of [
				[
					other,
					{
						...pipeline,
						accountId: other.id,
						id: sibling === "pipeline" ? "deploy" : pipeline.id,
					},
					stamp(0),
				],
				[account, pipeline, stamp(start)],
			] as const) {
				const lease = store.reservePipeline(owner, request, ["runner"], at);
				if (!lease) throw new Error("missing pipeline reservation");
				store.transition(
					lease.id,
					["reserved"],
					(entry) => {
						entry.state = "cancelled";
					},
					"ci.AdmissionRevoked",
					at,
				);
			}
			store.rebuild();
			const retry = store.reservePipeline(
				account,
				pipeline,
				["runner"],
				stamp(start + 10),
			);
			observe("claim", {
				authorized:
					!!retry &&
					store.authorizePipelineStart(
						retry.id,
						account,
						pipeline,
						stamp(start + 20),
					),
				ages,
			});
		} finally {
			store.close();
		}
	},
	check(_, trace, expected) {
		return differs("claim", pipelineLaw, trace[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "resetting the queue clock on retry",
			law: pipelineLaw,
			history: { enumerated: 0 },
			corrupt: (trace) =>
				trace.map((entry) => ({
					...entry,
					value: { authorized: true, ages: [10] },
				})),
		},
	],
});
