import { fileURLToPath } from "node:url";
import { checkProofs, mutants } from "../../../../scripts/checks/z3-proof.mts";

const proof = (name: string) =>
	fileURLToPath(new URL(`../proof/${name}`, import.meta.url));

await checkProofs([
	{ proof: proof("induction.mts") },
	...mutants(proof("induction.mts"), "HOSTING_TIME_PROOF_MUTATION", [
		"future",
		"equality",
	]),
	{ proof: proof("bridge_induction.mts") },
	...mutants(proof("bridge_induction.mts"), "HOSTING_BRIDGE_PROOF_MUTATION", ["truncate"]),
]);
