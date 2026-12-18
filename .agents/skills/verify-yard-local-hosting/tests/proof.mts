import { fileURLToPath } from "node:url";
import { checkProofs, mutants } from "../../../../scripts/checks/z3-proof.mts";

const proof = (name: string) =>
	fileURLToPath(new URL(`../proof/${name}`, import.meta.url));

await checkProofs([
	{ proof: proof("containers.mts") },
	...mutants(proof("containers.mts"), "HOBO_CONTAINER_POLICY_MUTATION", [
		"scope",
		"owner",
		"fee",
		"policy",
		"policyGraph",
		"admitted",
		"handoff",
		"handoffGraph",
	]),
	{ proof: proof("local.mts") },
	...mutants(proof("local.mts"), "YARD_LOCAL_PROOF_MUTATION", [
		"authority",
		"binding",
		"policy",
		"obligations",
		"evidence",
		"zero",
		"identities",
		"authorities",
		"context",
		"final_context",
		"generation",
	]),
	{ proof: proof("local_runtime.mts") },
	...mutants(proof("local_runtime.mts"), "HOBO_LOCAL_RUNTIME_MUTATION", [
		"derived",
		"declared",
		"derived_during",
		"declared_during",
		"approval",
		"derived_handoff",
		"declared_handoff",
		"mapping",
	]),
]);
