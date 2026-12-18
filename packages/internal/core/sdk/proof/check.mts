import { join } from "node:path";
import {
	checkProofs,
	mutants,
} from "../../../../../scripts/checks/z3-proof.mts";

const proof = join(import.meta.dirname, "grant-window.mts");
const claim = join(import.meta.dirname, "claim.mts");
await checkProofs(
	[
		{ proof: claim },
		...mutants(claim, "REMOVE_CAS", ["1"]),
		...mutants(claim, "OMIT_AGE", ["1"]),
		...mutants(claim, "PRE_DISPATCH", ["1"]),
		{ proof },
		...mutants(proof, "OMIT_REVOKE", ["1"]),
	],
	{ unset: ["PRE_DISPATCH", "OMIT_AGE", "REMOVE_CAS", "OMIT_REVOKE"] },
);
