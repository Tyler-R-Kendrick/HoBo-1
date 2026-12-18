import { fileURLToPath } from "node:url";
import { checkProofs, mutants } from "../../../../scripts/checks/z3-proof.mts";

const proof = (name: string) =>
	fileURLToPath(new URL(`../proof/${name}`, import.meta.url));

await checkProofs([
	{ proof: proof("ordering.mts") },
	...mutants(proof("ordering.mts"), "YARD_RESIDUAL_PROOF_MUTATION", [
		"price",
		"unit",
		"identity",
		"exact",
		"tie",
	]),
]);
