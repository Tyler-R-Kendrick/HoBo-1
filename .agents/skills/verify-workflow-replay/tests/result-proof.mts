import { fileURLToPath } from "node:url";
import { checkProofs } from "../../../../scripts/checks/z3-proof.mts";

const proof = (name: string) =>
	fileURLToPath(new URL(`../proof/${name}`, import.meta.url));

await checkProofs([
	{ proof: proof("result_snapshot.mts") },
	{ proof: proof("input_snapshot.mts") },
	{ proof: proof("run_id_boundary.mts") },
	{ proof: proof("terminal_history.mts") },
	{ proof: proof("step_journal.mts") },
]);
