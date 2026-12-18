import { fileURLToPath } from "node:url";
import {
	killCodeMutants,
	killModelMutants,
} from "../../../../scripts/checks/mutation-harness.mts";
import { checkProofs } from "../../../../scripts/checks/z3-proof.mts";

const skill = (relative: string) => fileURLToPath(new URL(`../${relative}`, import.meta.url));

killModelMutants(skill("models"), [
	{
		label: "duplicate provider allocation",
		model: "CiProviderAllocation",
		invariant: "NoDuplicateAdmission",
		before: "IF TRUE",
		after: "IF FALSE",
	},
	{
		label: "ignored provider spending",
		model: "CiProviderSnapshots",
		invariant: "NoUnderfundedAdmission",
		before: "IF reported + Cost <= Cap THEN",
		after: "IF Cost <= Cap THEN",
	},
	{
		label: "active hold",
		model: "CiBudget",
		invariant: "OfferFitsBudget",
		before: 'Offer == /\\ phase = "queued" /\\ observed + active + local + 1 <= Cap',
		after: 'Offer == /\\ phase = "queued" /\\ observed + local + 1 <= Cap',
	},
]);

const test = "test/budget-routing.property.test.ts";
const source = "src/routing.ts";
killCodeMutants({
	pkg: "packages/internal/ci/core",
	config: skill("models/vitest.config.mts"),
	restore: [test],
	cases: [
		{
			label: "duplicate payer inventory",
			source,
			test,
			before: "if (!hasUniqueCiOfferPayers(account.offers)) {",
			after: "if (false) {",
			pattern: "refuses duplicate offers sharing a provider account",
		},
		{
			label: "provider observation",
			source,
			test,
			before: "const providerSpent =\n\t\t\toffer.spentMicros +",
			after: "const providerSpent =\n\t\t\t0 +",
			pattern: "counts provider spending before admitting an offer",
		},
		{
			label: "unknown observation time",
			source,
			test,
			before: "return order === undefined || order >= 0;",
			after: "return order !== undefined && order >= 0;",
			pattern: "counts completed usage when the observation time is unknown",
		},
		{
			label: "active hold",
			source,
			test,
			before: "const held = active.reduce((sum, lease) => sum + lease.reservedPaidMicros, 0);",
			after: "const held = 0;",
			pattern: "counts active holds and unobserved settlement",
		},
	],
});

const proof = skill("proof/provider_induction.mts");
await checkProofs(
	([
		["ignore-observed", "observed spending is included"],
		["ignore-held", "held funds are included"],
	] as const).map(([mutation, failure]) => ({
		proof,
		env: { CI_PROVIDER_PROOF_MUTATION: mutation },
		expect: "counterexample" as const,
		label: mutation,
		fails: `FAIL ${failure}`,
	})),
);
