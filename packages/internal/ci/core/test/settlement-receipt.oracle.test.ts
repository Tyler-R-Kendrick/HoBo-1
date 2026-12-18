import { create } from "@bufbuild/protobuf";
import { BudgetReservationSchema } from "@hobo/economics-broker";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { LeaseSchema } from "../src/_generated/ci_pb.js";
import {
	ciExecutionDigest,
	ciFinancialPlanHash,
	ciRequestDigest,
	ciReservationId,
} from "../src/shared-budget.js";
import { assertCiParentSettlement } from "../src/store.js";

const coordinate = [
	"matched",
	"status",
	"reservationId",
	"requestDigest",
	"financialPlanHash",
	"executionDigest",
	"actualMicros",
	"tenantId",
	"budgetId",
	"periodId",
	"policyRevision",
	"missingIdentity",
	"usageEvidenceRef",
	"sourceStoppedEvidenceRef",
] as const;
const receiptLaw = "exact financial receipt";
const positions = [
	-1,
	0,
	1,
	2,
	1.5,
	Number.MAX_SAFE_INTEGER,
	Number.MAX_SAFE_INTEGER + 1,
];
const histories = coordinate.flatMap((field) =>
	positions.map((seq) => ({ field, seq })),
);

oracleProperty({
	id: "budget-settlement-receipt",
	owns: ["src/store.ts#assertCiParentSettlement"],
	law: {
		statement:
			"Every locally final charge requires a positive integral, safe parent ledger sequence and a settled receipt matching all pinned financial, execution, identity, charge and evidence coordinates.",
		authority:
			"docs/design/shared-budget-policy.md, reservation lifecycle and positive settlement receipts",
		limits:
			"Tests CI acceptance of the parent receipt. The authority's ledger persistence and quote hash construction have their own contracts.",
	},
	histories,
	label: ({ field, seq }) => `${field} at position ${seq}`,
	model: ({ field, seq }) =>
		field === "matched" && Number.isSafeInteger(seq) && seq > 0,
	driver({ field, seq }, observe) {
		const lease = create(LeaseSchema, {
			id: "lease",
			accountId: "worker",
			pipelineId: "pipeline",
			pipelineDigest: "plan",
			runAttempt: 1,
			budgetAdmissionAttempt: 1,
			budgetTenantId: "tenant",
			budgetId: "budget",
			budgetPeriodId: "period",
			budgetPolicyRevision: "revision",
			provider: "github",
			providerAccountId: "native",
			runsOn: "ubuntu-24.04",
			offerId: "runner",
			reservedPaidMicros: 40,
			paidMicros: 39,
		});
		const evidence = {
			usageEvidenceRef: "usage",
			sourceStoppedEvidenceRef: "stop",
		};
		const receipt = create(BudgetReservationSchema, {
			status: "settled",
			reservationId: ciReservationId(lease),
			requestDigest: ciRequestDigest(lease),
			financialPlanHash: ciFinancialPlanHash(lease),
			executionDigest: ciExecutionDigest(lease),
			identity: {
				tenantId: lease.budgetTenantId,
				budgetId: lease.budgetId,
				periodId: lease.budgetPeriodId,
				policyRevision: lease.budgetPolicyRevision,
			},
			ledgerSeq: seq,
			actualMicros: lease.paidMicros,
			...evidence,
		});
		switch (field) {
			case "matched":
				break;
			case "missingIdentity":
				delete receipt.identity;
				break;
			case "actualMicros":
				receipt.actualMicros++;
				break;
			case "tenantId":
			case "budgetId":
			case "periodId":
			case "policyRevision":
				if (receipt.identity) receipt.identity[field] = "another";
				break;
			default:
				receipt[field] = "another";
		}
		try {
			assertCiParentSettlement(lease, receipt, evidence);
			observe("accepted", true);
		} catch (e) {
			observe(
				"accepted",
				e instanceof Error &&
					e.message === "positive exact parent settlement receipt required"
					? false
					: "unexpected error",
			);
		}
	},
	check(_history, trace, expected) {
		return differs("accepted", receiptLaw, trace[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "accepting ledger position zero",
			law: receiptLaw,
			history: { enumerated: 1 },
			corrupt: (trace) => trace.map((t) => ({ ...t, value: true })),
		},
	],
});
