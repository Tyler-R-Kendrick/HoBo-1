import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { ProviderAccountExposureSchema } from "@hobo/economics-broker";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { githubCiProviders as oracleProviders } from "../../../providers/ci/runner-catalog/src/provider-contracts.js";
import { PipelineResultSchema } from "../src/_generated/ci_pb.js";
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
	"exact",
	"completed command",
	"wrong invoice",
	"wrong stop",
	"wrong payer",
	"wrong amount",
	"malformed time",
	"before admission",
] as const;
const histories = replies.flatMap((reply) =>
	[0, 199, 200, 201].map((amount) => ({ reply, amount })),
);
const correctionTime = new Date(Date.parse(NOW) + 1000).toISOString();
const replayTime = new Date(Date.parse(NOW) + 2000).toISOString();
const law = "reconciliation requires the same stopped native work";
const immutable = "final CI financial usage is immutable";
const badTime = "invalid CI reconciliation time";
const badProof =
	"native final usage and source retirement proof required for this CI execution";
const ineligible = "shared CI usage is not awaiting financial reconciliation";

oracleProperty({
	id: "ci-final-usage-reconciliation",
	owns: ["src/store.ts#LeaseStore.reconcileSharedBudget"],
	law: {
		statement:
			"An uncertain reservation closes once on a verified invoice received after admission. A duplicate must still match the original amount, payer, invoice and retirement evidence.",
		authority:
			"docs/design/shared-budget-policy.md, reservation lifecycle and reconciliation",
		limits:
			"One native provider, a claimed lease, and two independent SQLite journals. The trusted verifier accepts only the evidence for the fixture's operation.",
	},
	histories,
	label: ({ reply, amount }) => `${reply}, ${amount} microdollars`,
	model({ reply, amount }) {
		const accepted = reply === "exact" || reply === "completed command";
		const firstVerdict = accepted
			? "accepted"
			: reply === "malformed time" || reply === "before admission"
				? badTime
				: badProof;
		const duplicateVerdict =
			reply === "wrong invoice" || reply === "wrong amount"
				? immutable
				: firstVerdict;
		const settled = {
			state: "completed",
			invoice: "invoice",
			provenance: "provider-final",
			received: accepted ? NOW : correctionTime,
			charged: amount,
			spent: amount,
			held: 0,
			events: 1,
			overruns: Number(amount > 200),
		};
		return {
			first: accepted
				? settled
				: {
						state: "uncertain",
						invoice: "",
						provenance: "",
						received: "",
						charged: 0,
						spent: 0,
						held: 200,
						events: 0,
						overruns: 0,
					},
			firstAccepted: firstVerdict,
			exactAccepted: "accepted",
			parentCharge: amount,
			settled,
			duplicateAccepted: duplicateVerdict,
			afterReplay: settled,
		};
	},
	driver({ reply, amount }, observe) {
		const cleanup: (() => void)[] = [];
		try {
			const { parent, account, config, pipeline } =
				createBudgetStoreFixture(cleanup);
			const hooks = createCiSharedBudgetHooks({
				authority: parent,
				quoteLease,
				now: () => NOW,
				verifyFinalUsage: (lease, proof) =>
					proof.usageEvidenceRef === "invoice" &&
					proof.sourceStoppedEvidenceRef === "stopped" &&
					proof.providerAccounts?.length === 1 &&
					proof.providerAccounts[0]?.providerAccountId === "github:owned" &&
					proof.providerAccounts[0].liabilityMicros === lease.paidMicros,
			});
			const store = new LeaseStore(":memory:", undefined, {
				providers: oracleProviders,
				sharedBudget: hooks,
			});
			cleanup.push(() => store.close());
			store.configure(config, 0, NOW);
			const lease = store.reservePipeline(account, pipeline, ["native"], NOW);
			if (
				!lease ||
				!store.authorizePipelineStart(
					lease.id,
					account,
					pipeline,
					NOW,
					"before-open",
				)
			)
				throw new Error("missing funded pipeline");
			if (reply === "completed command") {
				store.transition(
					lease.id,
					["reserved"],
					(row) => {
						row.state = "running";
					},
					"ci.PipelineStarted",
					NOW,
				);
				store.recordPipelineResult(
					lease.id,
					create(PipelineResultSchema, {
						id: pipeline.id,
						status: "succeeded",
						backend: "gh-actions",
					}),
					NOW,
				);
				store.transition(
					lease.id,
					["running"],
					(row) => {
						row.state = "completed";
					},
					"ci.PipelineCompleted",
					NOW,
				);
			} else {
				store.transition(
					lease.id,
					["reserved"],
					(row) => {
						row.state = "uncertain";
					},
					"ci.ExecutionUncertain",
					NOW,
				);
			}
			const exact = {
				usageEvidenceRef: "invoice",
				sourceStoppedEvidenceRef: "stopped",
				providerAccounts: [
					create(ProviderAccountExposureSchema, {
						providerAccountId: "github:owned",
						liabilityMicros: amount,
					}),
				],
			};
			const alternate = {
				...exact,
				usageEvidenceRef:
					reply === "wrong invoice" ? "other" : exact.usageEvidenceRef,
				sourceStoppedEvidenceRef:
					reply === "wrong stop"
						? "different-operation"
						: exact.sourceStoppedEvidenceRef,
				providerAccounts:
					reply === "wrong payer"
						? [
								create(ProviderAccountExposureSchema, {
									providerAccountId: "another-payer",
									liabilityMicros: amount,
								}),
							]
						: exact.providerAccounts,
			};
			const at =
				reply === "malformed time"
					? "invalid"
					: reply === "before admission"
						? new Date(Date.parse(NOW) - 1).toISOString()
						: NOW;
			const deliver = (
				evidence: typeof exact,
				received: string,
				charge = amount,
			) => {
				try {
					const receipt = store.reconcileSharedBudget(
						lease.id,
						charge,
						evidence,
						received,
					);
					return receipt?.id === lease.id && receipt.paidMicros === charge
						? "accepted"
						: "incorrect receipt";
				} catch (error) {
					return error instanceof Error ? error.message : "unexpected refusal";
				}
			};
			const snapshot = () => {
				const accountState = parent.read(NOW);
				const row = store.get(lease.id);
				return {
					state: row?.state,
					invoice: row?.usageEvidenceRef,
					provenance: row?.usageProvenance,
					received: row?.settledAt,
					charged: row?.paidMicros,
					spent: accountState.spentMicros,
					held: accountState.reservedMicros,
					events: store
						.events()
						.filter((entry) => entry.type === "ci.HostSettled").length,
					overruns: store
						.events()
						.filter((entry) => entry.type === "ci.BudgetOverrun").length,
				};
			};
			const firstAccepted = deliver(
				alternate,
				at,
				reply === "wrong amount" ? amount + 1 : amount,
			);
			const first = snapshot();
			const exactAccepted = deliver(exact, correctionTime);
			const settled = snapshot();
			store.rebuild();
			const duplicateAccepted = deliver(
				alternate,
				reply === "malformed time" || reply === "before admission"
					? at
					: replayTime,
				reply === "wrong amount" ? amount + 1 : amount,
			);
			const parentCharge = parent.lookup(ciReservationId(lease))?.actualMicros;
			observe("journals", {
				first,
				firstAccepted,
				exactAccepted,
				parentCharge,
				settled,
				duplicateAccepted,
				afterReplay: snapshot(),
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
			name: "a second final settlement",
			law,
			history: { enumerated: 0 },
			corrupt: (trace) => trace.map((entry) => ({ ...entry, value: null })),
		},
	],
});

oracleProperty({
	id: "ci-reconciliation-eligibility",
	owns: ["src/store.ts#LeaseStore.reconcileSharedBudget"],
	law: {
		statement:
			"Reconciliation rejects an absent or active execution, an unfunded lease, an unavailable authority or an invalid amount before either journal changes.",
		authority:
			"packages/internal/ci/README.md, shared-budget financial recovery",
		limits:
			"One funded pipeline and one authority. The invoice replay oracle covers valid, uncertain work.",
	},
	histories: [
		"absent",
		"running",
		"local only",
		"no authority",
		"negative",
		"fractional",
		"unsafe",
	] as const,
	label: (mode) => mode,
	model: () => ({ verdict: ineligible, unchanged: true }),
	driver(mode, observe) {
		const cleanup: (() => void)[] = [];
		try {
			const { directory, account, config, pipeline, parent } =
				createBudgetStoreFixture(cleanup);
			if (mode === "local only") delete account.budgetPolicy;
			const hooks = createCiSharedBudgetHooks({
				authority: parent,
				quoteLease,
				now: () => NOW,
			});
			const file = join(directory, "ci.sqlite");
			const store = new LeaseStore(file, undefined, {
				providers: oracleProviders,
				sharedBudget: hooks,
			});
			cleanup.push(() => store.close());
			store.configure(config, 0, NOW);
			const lease = store.reservePipeline(account, pipeline, ["native"], NOW);
			if (!lease) throw new Error("fixture failed admission");
			if (mode === "running")
				store.transition(
					lease.id,
					["reserved"],
					(row) => {
						row.state = "running";
					},
					"ci.PipelineStarted",
					NOW,
				);
			const writer =
				mode === "no authority"
					? new LeaseStore(file, undefined, { providers: oracleProviders })
					: store;
			if (writer !== store) cleanup.push(() => writer.close());
			const before = [store.journalHead(), parent.read(NOW).reservedMicros];
			const amount =
				mode === "negative"
					? -1
					: mode === "fractional"
						? 0.5
						: mode === "unsafe"
							? Number.MAX_SAFE_INTEGER + 1
							: 0;
			let verdict = "accepted";
			try {
				writer.reconcileSharedBudget(
					mode === "absent" ? "missing" : lease.id,
					amount,
					{ usageEvidenceRef: "invoice", sourceStoppedEvidenceRef: "stop" },
					NOW,
				);
			} catch (error) {
				verdict = error instanceof Error ? error.message : "unexpected refusal";
			}
			observe("refusal", {
				verdict,
				unchanged:
					before[0] === store.journalHead() &&
					before[1] === parent.read(NOW).reservedMicros,
			});
		} finally {
			for (const close of cleanup.reverse()) close();
		}
	},
	check(_history, trace, expected) {
		return (
			differs(
				"refusal",
				"only eligible leases can reconcile",
				trace[0]?.value,
				expected,
			) ?? pass
		);
	},
	calibrations: [
		{
			name: "accept an invalid reconciliation",
			law: "only eligible leases can reconcile",
			history: { enumerated: 0 },
			corrupt: (trace) =>
				trace.map((row) => ({
					...row,
					value: { verdict: "accepted", unchanged: true },
				})),
		},
	],
});
