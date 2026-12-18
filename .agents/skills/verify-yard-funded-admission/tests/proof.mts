import { fileURLToPath } from "node:url";
import { checkProofs, mutants } from "../../../../scripts/checks/z3-proof.mts";

const proof = (name: string) =>
	fileURLToPath(new URL(`../proof/${name}`, import.meta.url));

await checkProofs([
	{ proof: proof("admission.mts") },
	...mutants(proof("admission.mts"), "YARD_FUNDED_PROOF_MUTATION", [
		"selection",
		"gate_quote",
		"gate_context",
		"hold_quote",
		"hold_context",
		"fresh",
		"final_context",
		"hold",
	]),
	{ proof: proof("policy_quote.mts") },
	...mutants(proof("policy_quote.mts"), "YARD_POLICY_PROOF_MUTATION", [
		"presence",
		"identifier",
		"digest",
		"proof_binding",
		"collision",
	]),
	{ proof: proof("quoted_work.mts") },
	...mutants(proof("quoted_work.mts"), "YARD_QUOTED_WORK_MUTATION", [
		"pre_work",
		"hold",
		"claim_plan",
		"effect_plan",
		"issued_effect",
		"final_work",
		"pre_collision",
		"post_collision",
	]),
]);
