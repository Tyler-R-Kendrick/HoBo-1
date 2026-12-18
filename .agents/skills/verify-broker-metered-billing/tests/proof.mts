import { fileURLToPath } from "node:url";
import { checkProofs, mutants } from "../../../../scripts/checks/z3-proof.mts";

const proof = (name: string) =>
	fileURLToPath(new URL(`../proof/${name}`, import.meta.url));

await checkProofs([
	{ proof: proof("induction.mts") },
	...mutants(proof("induction.mts"), "METERED_PROOF_MUTATION", [
		"omit-held",
		"ignore-overrun",
	]),
]);
