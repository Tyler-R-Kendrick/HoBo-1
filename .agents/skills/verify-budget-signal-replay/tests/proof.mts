import { fileURLToPath } from "node:url";
import { checkProofs, mutants } from "../../../../scripts/checks/z3-proof.mts";

const proof = (name: string) =>
	fileURLToPath(new URL(`../proof/${name}`, import.meta.url));

await checkProofs([
	{ proof: proof("decision.mts") },
	...mutants(proof("decision.mts"), "BUDGET_SIGNAL_PROOF_MUTATION", [
		"type",
		"scope",
		"payload",
		"metadata",
		"incomplete",
		"orphan",
	]),
]);
