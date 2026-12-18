import { fileURLToPath } from "node:url";
import { checkProofs } from "../../../../scripts/checks/z3-proof.mts";

const proof = (name: string) =>
	fileURLToPath(new URL(`../proof/${name}`, import.meta.url));

await checkProofs([
	{ proof: proof("timers.mts") },
	{ proof: proof("local_lease.mts") },
	{ proof: proof("replay_binding.mts") },
	{ proof: proof("run_identity.mts") },
]);
