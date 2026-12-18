import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
	fromBinary,
	fromJsonString,
	toBinary,
	toJson,
} from "@bufbuild/protobuf";
import { reflect } from "@bufbuild/protobuf/reflect";
import { canonicalJson } from "@hobo/contracts";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import {
	HostingBudgetSnapshotSchema,
	HostingChargeComponentSchema,
	HostingPlanningInputSchema,
} from "../src/_generated/hosting_planning_pb.js";
import {
	canonicalHostingEvidence,
	createHostingPlanningPass,
} from "../src/planner/hosting-budget.js";
import type { ResourceDefinition } from "../src/registry/catalog.js";

const text = readFileSync(
	new URL(
		"../contracts/hosting-budget-fixtures/valid-input.json",
		import.meta.url,
	),
	"utf8",
);
const definition: ResourceDefinition = {
	id: "a",
	providerId: "a",
	port: "compute",
	features: [],
	regions: ["us"],
	specificity: 1,
	priority: 0,
	cost: { sku: "a", marginalPrice: "1", unit: "hour" },
	satisfies: () => ({ kind: "full" }),
};
const modes = [
	"protobuf",
	"binary round trip",
	"JSON event",
	"empty metadata",
	"unrecognized charge",
	"malformed unknown list",
] as const;
const facts = [
	"original quote",
	"extra usage micro",
	"extra egress micro",
	"changed quote source",
] as const;
type Change = (typeof facts)[number];
function evidence(change: Change) {
	const message = fromJsonString(HostingPlanningInputSchema, text);
	const quote = message.quotes[0],
		component = quote?.components[0];
	if (!quote || !component) throw new Error("missing itemized golden quote");
	if (change === "extra usage micro") quote.rateMicros++;
	if (change === "extra egress micro") {
		component.boundedMicros++;
		const payer = message.providerBudgets.find(
			(budget) => budget.providerAccountId === "source",
		);
		if (!payer) throw new Error("missing source payer");
		payer.capMicros++;
	}
	if (change === "changed quote source")
		quote.source = "independent:amended-source";
	return message;
}
const law =
	"the commitment digest binds the complete financial document across protobuf and JSON";
oracleProperty({
	id: "hosting-commitment-wire-identity",
	owns: [
		"src/planner/hosting-budget.ts#canonicalHostingEvidence",
		"src/planner/hosting-budget.ts#withoutProtobufMetadata",
		"src/planner/hosting-budget.ts#commitment",
		"src/planner/hosting-charges.ts#hasUnknownField",
	],
	law: {
		statement:
			"A typed quote, its binary replay and its event JSON authorize the same documented amounts and SHA-256 digest. A real pricing or provenance change alters the digest. An unrecognized wire charge cannot authorize placement.",
		authority:
			"packages/cloud/data-models/hosting_planning.proto, HostingPlanCommitment; packages/cloud/README.md, Budget-aware hosting placement and admission",
		limits:
			"One golden application, its 100-microdollar native credit, a second source-egress payer, one changed quote fact, and the real protobuf and canonical JSON codecs.",
	},
	histories: modes.flatMap((mode) => facts.map((change) => ({ mode, change }))),
	label: ({ mode, change }) => `${mode}, ${change}`,
	model({ mode, change }) {
		if (mode === "unrecognized charge" || mode === "malformed unknown list")
			return { funded: false };
		const usage = Number(change === "extra usage micro");
		const egress = 60 + Number(change === "extra egress micro");
		const data = {
			budgetId: "hosting",
			tenantId: "tenant",
			scopeId: "camp:prod",
			periodId: "period:one",
			policyRevision: "r1",
			ledgerSeq: 1,
			currency: "USD",
			expectedMicros: 50 + usage,
			reservedMicros: egress + usage,
			validUntilMs: 36000000,
			allocations: [
				{
					resourceName: "app",
					definitionId: "a",
					quoteId: "quote:a",
					providerAccountId: "account:a",
					entitlementId: "promo",
					expectedMicros: 50 + usage,
					reservedMicros: egress + usage,
					reservedEntitlementQuantity: 100,
					providerCharges: [
						{
							providerAccountId: "account:a",
							expectedMicros: usage,
							reservedMicros: usage,
						},
						{
							providerAccountId: "source",
							expectedMicros: 50,
							reservedMicros: egress,
						},
					],
					entitlementClaims: [
						{
							entitlementId: "promo",
							unit: "micros",
							quantity: 100,
							costClass: "usage",
						},
					],
				},
			],
			evidence: toJson(HostingPlanningInputSchema, evidence(change), {
				alwaysEmitImplicit: true,
			}),
		};
		const document = canonicalJson(data);
		return {
			funded: true,
			document,
			digest: `sha256:${createHash("sha256").update(document).digest("hex")}`,
		};
	},
	driver({ mode, change }, observe) {
		try {
			let message = evidence(change);
			if (mode === "binary round trip")
				message = fromBinary(
					HostingPlanningInputSchema,
					toBinary(HostingPlanningInputSchema, message),
				);
			if (mode === "JSON event")
				message = fromJsonString(
					HostingPlanningInputSchema,
					JSON.stringify(toJson(HostingPlanningInputSchema, message)),
				);
			const component = message.quotes[0]?.components[0];
			if (!message.budget || !component)
				throw new Error("missing native money");
			if (mode === "empty metadata") {
				reflect(HostingBudgetSnapshotSchema, message.budget).setUnknown([]);
				reflect(HostingChargeComponentSchema, component).setUnknown([]);
			}
			if (mode === "malformed unknown list")
				Object.assign(component, { $unknown: { length: 0 } });
			if (mode === "unrecognized charge") {
				component.$unknown = [
					{ no: 99, wireType: 0, data: new Uint8Array([1]) },
				];
			}
			const planner = createHostingPlanningPass({
				...message,
				budget: message.budget,
			});
			if (!planner.evaluate("app", definition).ok) {
				observe("financial document", { funded: false });
				return;
			}
			planner.commit("app", definition);
			const { commitmentHash, ...body } = planner.commitment();
			observe("financial document", {
				funded: true,
				document: canonicalHostingEvidence(body),
				digest: commitmentHash,
			});
		} catch (error) {
			observe("financial document", { error: String(error) });
		}
	},
	check: (_h, trace, expected) =>
		differs("financial document", law, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "discard the measured source-egress bound",
			law,
			history: { enumerated: 2 },
			corrupt: (trace) =>
				trace.map((e) => ({
					...e,
					value: { ...Object(e.value), digest: "sha256:missing-egress" },
				})),
		},
	],
});
