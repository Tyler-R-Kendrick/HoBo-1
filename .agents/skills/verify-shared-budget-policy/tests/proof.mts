import { fileURLToPath } from "node:url";
import { checkProofs, mutants } from "../../../../scripts/checks/z3-proof.mts";

const proof = (name: string) =>
	fileURLToPath(new URL(`../proof/${name}`, import.meta.url));

await checkProofs([
	{ proof: proof("policy_proof.mts") },
	...mutants(proof("policy_proof.mts"), "SHARED_POLICY_PROOF_MUTATION", [
		"omit-cost",
		"omit-native",
	]),
]);
