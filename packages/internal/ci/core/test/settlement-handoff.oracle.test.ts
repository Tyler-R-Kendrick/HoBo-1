import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { ProviderAccountExposureSchema } from "@hobo/economics-broker";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { githubCiProviders as oracleProviders } from "../../../providers/ci/runner-catalog/src/provider-contracts.js";
import {
	ConnectionSchema,
	JobSchema,
	PipelineResultSchema,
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

const replies = [
	"estimate",
	"exact",
	"different receipt",
	"unavailable",
	"missing stop",
	"wrong host",
	"invalid duration",
	"invalid usage window",
] as const;
const histories = replies.flatMap((reply) =>
	[0, 1, 2, 3].map((minutes) => ({ reply, minutes })),
);
const law = "one charge across two durable journals";
const expectedErrors = {
	estimate: "",
	exact: "",
	"different receipt": "positive exact parent settlement receipt required",
	unavailable: "shared CI budget authority unavailable",
	"missing stop":
		"native final usage and source retirement proof required for this CI execution",
	"wrong host": "host run mismatch",
	"invalid duration": "invalid settlement",
	"invalid usage window": "invalid settlement completion time",
} satisfies Record<(typeof replies)[number], string>;

oracleProperty({
	id: "host-settlement-handoff",
	owns: [
		"src/store.ts#LeaseStore.settle",
		"src/usage-time.ts#validCiUsageWindow",
	],
	law: {
		statement:
			"Completion must fall between admission and reporting. An estimate retains the hold and the reported result. Final usage records its invoice reference, preserves that result if omitted, and closes the hold exactly once after an exact parent receipt.",
		authority:
			"docs/design/shared-budget-policy.md, reservation lifecycle and reconciliation",
		limits:
			"One claimed GitHub host backed by real, separate CI and Broker SQLite journals. Provider evidence and a corrupted return receipt are supplied at their respective public boundaries.",
	},
	histories,
	label: ({ reply, minutes }) => `${reply}, ${minutes} billed minutes`,
	model({ reply, minutes }) {
		const paid = minutes * 100;
		const complete = {
			state: "completed",
			paid,
			held: 0,
			spent: paid,
			parentState: "settled",
			pending: [70],
			runResult: "passed",
			provenance: "provider-final",
			invoice: "provider:invoice/7",
			settledEvents: 1,
		};
		const error = expectedErrors[reply];
		const parentCommitted = reply === "different receipt";
		const first =
			reply === "exact"
				? complete
				: {
						state: reply === "estimate" ? "uncertain" : "running",
						paid: reply === "estimate" ? paid : 0,
						held: parentCommitted ? 0 : 200,
						spent: parentCommitted ? paid : 0,
						parentState: parentCommitted
							? "settled"
							: reply === "estimate"
								? "uncertain"
								: "held",
						pending: reply === "estimate" ? [70] : [],
						runResult: reply === "estimate" ? "passed" : null,
						provenance: reply === "estimate" ? "estimated" : "",
						invoice: "",
						settledEvents: 0,
					};
		return { error, first, retried: complete, replayed: complete };
	},
	driver({ reply, minutes }, observe) {
		const cleanup: (() => void)[] = [];
		try {
			const { account, config, directory, parent } =
				createBudgetStoreFixture(cleanup);
			const job = create(JobSchema, {
				id: 7,
				runId: 6,
				runAttempt: 1,
				repositoryId: 9,
				installationId: 2,
				repository: "org/repo",
				action: "queued",
			});
			config.connections = [
				create(ConnectionSchema, {
					accountId: account.id,
					repositoryId: job.repositoryId,
					repository: job.repository,
					installationId: job.installationId,
					runnerGroupId: 1,
					bridgeWorkflow: "hobo-ci-host.yml",
					bridgeRef: "main",
					bridgeSha: "0".repeat(40),
					dispatcherActorId: 1,
					allowedEvents: ["push"],
					allowedRefs: ["refs/heads/main"],
					trustedRepositoryAcknowledged: true,
				}),
			];
			const path = join(directory, "ci.sqlite");
			const evidence = {
				usageEvidenceRef: "provider:invoice/7",
				sourceStoppedEvidenceRef: "provider:stopped/7",
				providerAccounts: [
					create(ProviderAccountExposureSchema, {
						providerAccountId: "github:owned",
						liabilityMicros: minutes * 100,
					}),
				],
			};
			const hooks = createCiSharedBudgetHooks({
				authority: parent,
				quoteLease,
				now: () => NOW,
				verifyFinalUsage: (lease, proof) =>
					lease.paidMicros === minutes * 100 &&
					proof.usageEvidenceRef === evidence.usageEvidenceRef &&
					proof.sourceStoppedEvidenceRef === evidence.sourceStoppedEvidenceRef,
			});
			let firstAttempt = true;
			const options = {
				sharedBudget: {
					...hooks,
					settle(
						lease: Parameters<typeof hooks.settle>[0],
						proof: Parameters<typeof hooks.settle>[1],
					) {
						const receipt = hooks.settle(lease, proof);
						return firstAttempt && reply === "different receipt"
							? { ...receipt, usageEvidenceRef: "another invoice" }
							: receipt;
					},
				},
			};
			let store = new LeaseStore(path, undefined, {
				providers: oracleProviders,
				...options,
			});
			cleanup.push(() => store.close());
			store.configure(config, 0, NOW);
			const reservation = store.reserve(account, job, NOW);
			if (!reservation)
				throw new Error("fixture host must have a funded reservation");
			const id = reservation.id;
			const unmet = create(JobSchema, { ...job, id: 70 });
			const result = create(PipelineResultSchema, {
				id: "build",
				backend: "gh-actions",
				status: "passed",
			});
			store.transition(
				id,
				["reserved"],
				(lease) => {
					lease.state = "running";
					lease.hostRunId = 8;
				},
				"ci.HostRunning",
				NOW,
			);
			const snapshot = () => {
				const local = store.get(id);
				const ledger = parent.read(NOW);
				return {
					state: local?.state,
					paid: local?.paidMicros,
					runResult: local?.result?.status ?? null,
					provenance: local?.usageProvenance,
					invoice: local?.usageEvidenceRef,
					held: ledger.reservedMicros,
					spent: ledger.spentMicros,
					parentState: parent.lookup(ciReservationId(reservation))?.status,
					pending: store.pendingJobs().map((item) => item.id),
					settledEvents: store
						.events()
						.filter((event) => event.type === "ci.HostSettled").length,
				};
			};
			if (reply === "unavailable") {
				store.close();
				store = new LeaseStore(path, undefined, { providers: oracleProviders });
			}
			let error = "";
			try {
				const proof =
					reply === "estimate"
						? undefined
						: reply === "missing stop"
							? { ...evidence, sourceStoppedEvidenceRef: "" }
							: evidence;
				const billed =
					reply === "invalid duration"
						? [NaN, -1, Infinity, Number.MAX_SAFE_INTEGER + 1][minutes]
						: minutes;
				if (billed === undefined) throw new Error("unsupported duration case");
				const reportedAt =
					reply === "invalid usage window" && minutes === 0
						? "bad report time"
						: reply === "exact"
							? "2026-10-30T12:01:00Z"
							: NOW;
				const completedAt =
					reply === "invalid usage window"
						? [
								NOW,
								"2026-10-30T11:59:59.999Z",
								"2026-10-30T12:00:00.001Z",
								"bad completion time",
							][minutes]
						: reply === "exact"
							? "2026-10-30T12:00:30Z"
							: NOW;
				if (!completedAt) throw new Error("unsupported completion time case");
				store.settle(
					id,
					reply === "wrong host" ? 10 : 8,
					billed,
					reportedAt,
					unmet,
					completedAt,
					result,
					proof,
				);
			} catch (cause) {
				error = cause instanceof Error ? cause.message : String(cause);
			}
			const first = snapshot();
			firstAttempt = false;
			store.close();
			store = new LeaseStore(path, undefined, {
				providers: oracleProviders,
				...options,
			});

			store.settle(
				id,
				8,
				minutes,
				NOW,
				unmet,
				NOW,
				reply === "estimate" ? undefined : result,
				evidence,
			);
			const retried = snapshot();
			store.settle(id, 8, minutes, NOW, unmet, NOW, result, evidence);
			store.rebuild();
			observe("journals", { error, first, retried, replayed: snapshot() });
		} catch (cause) {
			observe("journals", {
				failure: cause instanceof Error ? cause.message : String(cause),
			});
		} finally {
			for (const close of cleanup.reverse()) close();
		}
	},
	check(_h, trace, expected) {
		return differs("journals", law, trace[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "finalizing local usage on an estimate",
			law,
			history: { enumerated: 1 },
			corrupt: (trace) =>
				trace.map((t) => ({
					...t,
					value: { ...Object(t.value), first: { state: "completed" } },
				})),
		},
	],
});
