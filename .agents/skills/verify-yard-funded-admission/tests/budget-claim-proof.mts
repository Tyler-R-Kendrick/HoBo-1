import { fileURLToPath } from "node:url";
import { checkProofs, mutants } from "../../../../scripts/checks/z3-proof.mts";

const proof = (name: string) =>
	fileURLToPath(new URL(`../proof/${name}`, import.meta.url));

await checkProofs([
	{ proof: proof("budget_claim.mts") },
	{ proof: proof("uncertainty_binding.mts") },
	...mutants(proof("budget_claim.mts"), "YARD_BUDGET_CLAIM_PROOF_MUTATION", [
		"returned",
		"stored",
		"boundary",
		"reservation",
		"request",
		"quote",
		"quote_digest",
		"identity",
		"execution",
		"amount",
		"unknown_stop",
		"unknown_report",
	]),
]);
