import { fileURLToPath } from "node:url";
import { checkProofs, mutants } from "../../../../scripts/checks/z3-proof.mts";

const proof = (name: string) =>
	fileURLToPath(new URL(`../proof/${name}`, import.meta.url));

await checkProofs([
	{ proof: proof("budget_fallback.mts") },
	...mutants(proof("budget_fallback.mts"), "HOBO_BUDGET_FALLBACK_MUTATION", [
		"early",
		"fallback",
		"start",
		"preview",
	]),
]);
