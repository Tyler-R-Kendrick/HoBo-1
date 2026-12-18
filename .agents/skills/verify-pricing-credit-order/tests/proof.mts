import { fileURLToPath } from "node:url";
import { checkProofs } from "../../../../scripts/checks/z3-proof.mts";

const proof = (name: string) =>
	fileURLToPath(new URL(`../proof/${name}`, import.meta.url));

await checkProofs([
	{ proof: proof("credit_induction.mts") },
	{ proof: proof("source_induction.mts") },
	{ proof: proof("value_induction.mts") },
]);
