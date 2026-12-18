import { fileURLToPath } from "node:url";
import { checkProofs, mutants } from "../../../../scripts/checks/z3-proof.mts";

const proof = (name: string) =>
	fileURLToPath(new URL(`../proof/${name}`, import.meta.url));

await checkProofs([
	{ proof: proof("pool_routing_induction.mts"), env: { POOL_PROOF_MUTATION: "none" } },
	...mutants(proof("pool_routing_induction.mts"), "POOL_PROOF_MUTATION", [
		"admit-down",
		"unproven-zero",
		"probational-equal",
		"off-by-one",
		"no-decrement",
		"merge-best",
		"no-evidence-admitted",
		"cross-class",
		"stale-as-fresh",
		"timeout-ignored",
		"ignore-ledger",
		"ignore-run",
	]),
]);
