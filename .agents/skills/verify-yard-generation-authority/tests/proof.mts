import { fileURLToPath } from "node:url";
import { checkProofs, mutants } from "../../../../scripts/checks/z3-proof.mts";

const proof = (name: string) =>
	fileURLToPath(new URL(`../proof/${name}`, import.meta.url));

await checkProofs([
	{ proof: proof("authority.mts") },
	...mutants(proof("authority.mts"), "YARD_GENERATION_AUTHORITY_MUTATION", [
		"policy",
		"runtime",
		"connector",
		"effect",
		"hold",
		"post",
		"pin",
		"mark",
		"report",
		"snapshot",
	]),
]);
