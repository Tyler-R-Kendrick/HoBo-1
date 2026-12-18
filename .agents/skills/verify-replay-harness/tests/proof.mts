import { fileURLToPath } from "node:url";
import { checkProofs } from "../../../../scripts/checks/z3-proof.mts";

const proof = (name: string) =>
	fileURLToPath(new URL(`../proof/${name}`, import.meta.url));

await checkProofs([
	{ proof: proof("cleanup.mts") },
	{ proof: proof("vector.mts") },
	{ proof: proof("snapshot.mts") },
	{ proof: proof("sequence_safety.mts") },
]);
