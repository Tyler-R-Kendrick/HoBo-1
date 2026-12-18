import { join } from "node:path";
import { clone, create } from "@bufbuild/protobuf";
import {
	type BudgetReservation,
	BudgetReservationSchema,
} from "@hobo/economics-broker";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import * as fc from "fast-check";
import { githubCiProviders as oracleProviders } from "../../../providers/ci/runner-catalog/src/provider-contracts.js";
import { JobSchema, type Lease } from "../src/_generated/ci_pb.js";
import {
	ciExecutionDigest,
	ciRequestDigest,
	ciReservationId,
	createCiSharedBudgetHooks,
} from "../src/shared-budget.js";
import { LeaseStore } from "../src/store.js";
import {
	createBudgetStoreFixture,
	NOW,
	quoteLease,
} from "./fixtures/shared-budget-store.js";

const modes = [
	"exact",
	"not cancelled",
	"no parent",
	"unknown lease",
	"no shared policy",
	"unverified",
	"claimed",
	"lost acknowledgement",
	"empty proof",
	"missing identity",
	"tenantId",
	"budgetId",
	"periodId",
	"policyRevision",
	"status",
	"reservationId",
	"requestDigest",
	"financialPlanHash",
	"executionDigest",
	"usageEvidenceRef",
	"sourceStoppedEvidenceRef",
	"actual charge",
	"wrong bound",
	"wrong payer",
	"duplicate payer",
	"missing payer",
	"wrong payer bound",
	"zero sequence",
	"negative sequence",
	"fractional sequence",
	"unsafe sequence",
] as const;
type Mode = (typeof modes)[number];
type History = { mode: Mode; rate: number };
const law = "one unused release across two durable journals";
const preconditions = [
	"not cancelled",
	"no parent",
	"unknown lease",
	"no shared policy",
	"unverified",
	"claimed",
];

function alterReceipt(mode: Mode, receipt: BudgetReservation) {
	const row = clone(BudgetReservationSchema, receipt);
	switch (mode) {
		case "empty proof":
			row.usageEvidenceRef = "";
			row.sourceStoppedEvidenceRef = "";
			break;
		case "missing identity":
			delete row.identity;
			break;
		case "tenantId":
		case "budgetId":
		case "periodId":
		case "policyRevision":
			if (row.identity) row.identity[mode] = "foreign";
			break;
		case "status":
		case "reservationId":
		case "requestDigest":
		case "financialPlanHash":
		case "executionDigest":
		case "usageEvidenceRef":
		case "sourceStoppedEvidenceRef":
			row[mode] = "foreign";
			break;
		case "actual charge":
			row.actualMicros = 1;
			break;
		case "wrong bound":
			row.reservedMicros++;
			break;
		case "missing payer":
			row.providerAccounts = [];
			break;
		case "duplicate payer":
			row.providerAccounts.push(...row.providerAccounts);
			break;
		case "wrong payer":
		case "wrong payer bound": {
			const payer = row.providerAccounts[0];
			if (!payer) throw new Error("missing fixture payer");
			if (mode === "wrong payer") payer.providerAccountId = "depot:owned";
			else payer.liabilityMicros++;
			break;
		}
		case "zero sequence":
			row.ledgerSeq = 0;
			break;
		case "negative sequence":
			row.ledgerSeq = -1;
			break;
		case "fractional sequence":
			row.ledgerSeq = 1.5;
			break;
		case "unsafe sequence":
			row.ledgerSeq = Number.MAX_SAFE_INTEGER + 1;
			break;
	}
	return row;
}

oracleProperty({
	id: "unused-release-handoff",
	owns: [
		"src/store.ts#ciParentReleaseEvidenceRef",
		"src/store.ts#LeaseStore.releaseUnusedSharedBudget",
	],
	law: {
		statement:
			"A cancelled, unclaimed hold is released once. Both journals must agree on the original scope, payer, amount, evidence and journal position before CI records a zero-cost release. Replay preserves that receipt.",
		authority:
			"docs/design/shared-budget-policy.md, reservation lifecycle; packages/internal/ci/README.md, unused parent release",
		limits:
			"A native GitHub pipeline uses separate real SQLite journals. The driver varies the verified evidence or the acknowledgement returned across the parent boundary.",
	},
	histories: {
		arbitrary: fc.record({
			mode: fc.constantFrom(...modes),
			rate: fc.integer({ min: 0, max: 145 }),
		}),
		bases: 1,
		runs: 8,
		fixedSeeds: [75314],
		states: [...modes],
		constructed: modes.map((mode) => ({
			name: mode,
			enters: [mode],
			build: (h: History) => ({ ...h, mode }),
		})),
	},
	label: ({ mode, rate }) => `${mode}, rate ${rate}`,
	model({ mode, rate }) {
		const noParentHold = mode === "no shared policy";
		const committed = !preconditions.includes(mode);
		const proofError = "durable cancelled-before-claim CAS evidence required";
		const receiptError = "positive exact parent release receipt required";
		const stateError = "unused shared CI hold is not durably cancelled";
		const first = {
			error:
				mode === "exact"
					? ""
					: mode === "claimed" || mode === "unverified"
						? proofError
						: preconditions.includes(mode)
							? stateError
							: mode === "lost acknowledgement"
								? "lost acknowledgement"
								: receiptError,
			local: mode === "exact" ? "exact receipt" : "no receipt",
			events: Number(mode === "exact"),
			dated: true,
			status: noParentHold ? "absent" : committed ? "released" : "held",
			held: noParentHold || committed ? 0 : 2 * rate,
			spent: 0,
		};
		const released = {
			error: "",
			local: "exact receipt",
			events: 1,
			dated: true,
			status: "released",
			held: 0,
			spent: 0,
		};
		const permanent = noParentHold || mode === "claimed";
		return {
			first,
			retried: permanent ? first : released,
			replay: permanent ? first : released,
			conflictingReplay: permanent
				? first
				: { ...released, error: "parent release receipt replay differs" },
		};
	},
	driver({ mode, rate }, observe) {
		const cleanup: (() => void)[] = [];
		try {
			const { parent, account, config, pipeline, directory } =
				createBudgetStoreFixture(cleanup);
			const offer = account.offers[0];
			if (!offer) throw new Error("missing fixture offer");
			offer.priceMicrosPerMinute = rate;
			if (mode === "no shared policy") delete account.budgetPolicy;
			const hooks = createCiSharedBudgetHooks({
				authority: parent,
				quoteLease,
				now: () => NOW,
				verifyUnused: (_lease, ref) => ref === "unused:verified",
			});
			const path = join(directory, "ci.sqlite");
			let firstCall = true;
			let conflictingReplay = false;
			const sharedBudget = {
				...hooks,
				releaseUnused(lease: Lease, proof: string) {
					const receipt = hooks.releaseUnused(
						lease,
						firstCall && mode === "empty proof" ? "unused:verified" : proof,
					);
					if (firstCall && mode === "lost acknowledgement")
						throw new Error("lost acknowledgement");
					if (conflictingReplay)
						return { ...receipt, ledgerSeq: receipt.ledgerSeq + 1 };
					return firstCall ? alterReceipt(mode, receipt) : receipt;
				},
			};
			let store = new LeaseStore(path, undefined, {
				providers: oracleProviders,
				sharedBudget,
			});
			cleanup.push(() => store.close());
			store.configure(config, 0, NOW);
			const lease = store.reservePipeline(account, pipeline, ["native"], NOW);
			if (!lease) throw new Error("missing fixture reservation");
			const id = lease.id;
			const reservationId =
				mode === "no shared policy" ? "" : ciReservationId(lease);
			const cancel = () =>
				store.transition(
					id,
					["reserved"],
					(row) => {
						row.state = "cancelled";
					},
					"ci.LeaseCancelled",
					NOW,
				);
			if (mode === "claimed")
				parent.claimExecution({
					reservationId,
					requestDigest: ciRequestDigest(lease),
					executionDigest: ciExecutionDigest(lease),
				});
			if (mode !== "not cancelled") cancel();
			if (mode === "no parent") {
				store.close();
				store = new LeaseStore(path, undefined, { providers: oracleProviders });
			}
			const started = Date.now();
			const attempt = (target: string, proof: string) => {
				let error = "";
				try {
					store.releaseUnusedSharedBudget(
						target,
						proof,
						firstCall ? undefined : NOW,
					);
				} catch (cause) {
					error = cause instanceof Error ? cause.message : String(cause);
				}
				const receipt = parent.lookup(reservationId);
				const ref = store.get(id)?.budgetReleaseEvidenceRef;
				const ledger = parent.read(NOW);
				const releases = store
					.events()
					.filter(
						(event) =>
							event.type === "ci.ParentBudgetReleased" && event.leaseId === id,
					);
				return {
					error,
					local: !ref
						? "no receipt"
						: receipt &&
								ref ===
									`ci-parent-release:${reservationId}:${receipt.ledgerSeq}`
							? "exact receipt"
							: "foreign receipt",
					events: releases.length,
					dated: releases.every(
						({ at }) =>
							at === NOW ||
							(Date.parse(at) >= started && Date.parse(at) <= Date.now()),
					),
					status: receipt?.status ?? "absent",
					held: ledger.reservedMicros,
					spent: ledger.spentMicros,
				};
			};
			const first = attempt(
				mode === "unknown lease" ? "no-such-lease" : id,
				mode === "empty proof"
					? ""
					: mode === "unverified"
						? "unverified"
						: "unused:verified",
			);
			firstCall = false;
			store.close();
			store = new LeaseStore(path, undefined, {
				providers: oracleProviders,
				sharedBudget,
			});
			if (mode === "not cancelled") cancel();
			const retried = attempt(id, "unused:verified");
			store.rebuild();
			const replay = attempt(id, "unused:verified");
			conflictingReplay = true;
			observe("journals", {
				first,
				retried,
				replay,
				conflictingReplay: attempt(id, "unused:verified"),
			});
		} catch (error) {
			observe("journals", {
				error: error instanceof Error ? error.message : String(error),
			});
		} finally {
			for (const close of cleanup.reverse()) close();
		}
	},
	reached: (h) => [h.mode],
	check: (_h, trace, expected) =>
		differs("journals", law, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "accept release without a matching payer",
			law,
			history: { constructed: "wrong payer" },
			corrupt: (trace) =>
				trace.map((entry) => ({
					...entry,
					value: { ...Object(entry.value), first: { local: "exact receipt" } },
				})),
		},
	],
});

const workflowReleaseLaw =
	"workflow requeue cannot release a native pipeline's shared hold";
oracleProperty({
	id: "shared-requeue-authority",
	owns: [
		"src/store.ts#LeaseStore.cancelAndRequeue",
		"src/store.ts#LeaseStore.abortIsolatedAndRequeue",
		"src/store.ts#isOriginalCiWorkflowDemand",
	],
	law: {
		statement:
			"Cancelling the original workflow job requeues that job and keeps the parent's liability until independent unused proof arrives. Native pipelines have their own recovery lifecycle; workflow requeue cannot cancel or release their holds.",
		authority:
			"packages/internal/ci/README.md, Lease stores and unused parent release; docs/design/shared-budget-policy.md, reservation lifecycle",
		limits:
			"Separate real SQLite CI and parent budget journals. The provider is GitHub for workflow cancellation and a box worker for native abort.",
	},
	histories: ["workflow cancel", "native cancel", "native abort"] as const,
	label: (h) => h,
	model(h) {
		const workflow = h === "workflow cancel";
		return {
			local: workflow ? "cancelled" : "reserved",
			pending: workflow ? [7] : [],
			before: "held",
			outcome: workflow
				? "released"
				: "unused shared CI hold is not durably cancelled",
			after: workflow ? "released" : "held",
		};
	},
	driver(h, observe) {
		const cleanup: (() => void)[] = [];
		try {
			const { parent, account, pipeline } = createBudgetStoreFixture(cleanup);
			const offer = account.offers[0];
			if (!offer) throw new Error("missing offer");
			if (h === "native abort") {
				offer.provider = "hobo-box-worker";
				offer.backend = "isolated-container";
				offer.runsOn = "hobo-isolated-worker";
				offer.freeMinutes = 0;
				offer.priceMicrosPerMinute = 0;
				offer.budgetMicros = 0;
			}
			const store = new LeaseStore(":memory:", undefined, {
				providers: oracleProviders,
				sharedBudget: createCiSharedBudgetHooks({
					authority: parent,
					quoteLease,
					now: () => NOW,
					verifyUnused: (_lease, proof) => proof === "unused:verified",
				}),
			});
			cleanup.push(() => store.close());
			const workflow = create(JobSchema, {
				id: 7,
				runId: 70,
				runAttempt: 1,
				repositoryId: 1,
				repository: "example/repository",
				installationId: 1,
				action: "queued",
			});
			const lease =
				h === "workflow cancel"
					? store.reserve(account, workflow, NOW)
					: store.reservePipeline(account, pipeline, ["native"], NOW);
			if (!lease) throw new Error("fixture did not acquire its shared hold");

			const job =
				h === "workflow cancel"
					? workflow
					: create(JobSchema, {
							runAttempt: lease.runAttempt,
							action: "queued",
						});
			if (h === "native abort")
				store.abortIsolatedAndRequeue(lease.id, job, NOW);
			else store.cancelAndRequeue(lease.id, job, NOW);
			store.rebuild();
			const reservationId = ciReservationId(lease);
			const before = parent.lookup(reservationId)?.status;
			let outcome = "released";
			try {
				store.releaseUnusedSharedBudget(lease.id, "unused:verified", NOW);
			} catch (e) {
				outcome = e instanceof Error ? e.message : String(e);
			}
			observe("handoff", {
				local: store.get(lease.id)?.state,
				pending: store.pendingJobs().map((j) => j.id),
				before,
				outcome,
				after: parent.lookup(reservationId)?.status,
			});
		} catch (e) {
			observe("handoff", e instanceof Error ? e.message : String(e));
		} finally {
			for (const release of cleanup.reverse()) release();
		}
	},
	check(_h, t, expected) {
		return (
			differs("handoff", workflowReleaseLaw, t[0]?.value, expected) ?? pass
		);
	},
	calibrations: [
		{
			name: "releasing native custody from a workflow callback",
			law: workflowReleaseLaw,
			history: { enumerated: 1 },
			corrupt: (t) =>
				t.map((e) => ({
					...e,
					value: { ...Object(e.value), after: "released" },
				})),
		},
	],
});
