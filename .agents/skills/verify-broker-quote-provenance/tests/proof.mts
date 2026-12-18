import { fileURLToPath } from "node:url";
import { checkProofs, mutants } from "../../../../scripts/checks/z3-proof.mts";

const proof = (name: string) =>
	fileURLToPath(new URL(`../proof/${name}`, import.meta.url));

await checkProofs([
	{ proof: proof("induction.mts") },
	...mutants(proof("induction.mts"), "QUOTE_PROVENANCE_PROOF_MUTATION", [
		"attestation",
		"mutation",
		"bound",
		"policy",
		"budget",
		"legacy",
	]),
]);
