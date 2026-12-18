import { fileURLToPath } from "node:url";
import { checkProofs, mutants } from "../../../../scripts/checks/z3-proof.mts";

const proof = (name: string) =>
	fileURLToPath(new URL(`../proof/${name}`, import.meta.url));

await checkProofs([
	{ proof: proof("local_work_binding.mts") },
	...mutants(proof("local_work_binding.mts"), "HOBO_LOCAL_WORK_MUTATION", [
		"snapshot",
		"materialize",
		"bind",
		"digest",
		"approval",
		"handoff",
		"worker",
		"execute",
	]),
]);
