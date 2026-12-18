import { fileURLToPath } from "node:url";
import { checkProofs, mutants } from "../../../../scripts/checks/z3-proof.mts";

const proof = (name: string) =>
	fileURLToPath(new URL(`../proof/${name}`, import.meta.url));

await checkProofs([
	{ proof: proof("runtime_inference.mts") },
	...mutants(proof("runtime_inference.mts"), "HOBO_BINDLE_RUNTIME_MUTATION", [
		"drop_oci",
		"drop_wasm",
		"drop_declared",
		"invent_oci",
		"invent_wasm",
		"drop_mixed",
	]),
]);
