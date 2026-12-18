import { fileURLToPath } from "node:url";
import { checkProofs } from "../../../../scripts/checks/z3-proof.mts";

const proof = fileURLToPath(
	new URL("../proof/camp_binding.mts", import.meta.url),
);

await checkProofs([
	{ proof },
	...([
		["parent", "selected Camp has the Yard prefix"],
		["explicit", "explicit identity is preserved"],
		["environment", "generated identity uses requested environment"],
		["invalid", "invalid environment is refused"],
	] as const).map(([mutation, obligation]) => ({
		proof,
		env: { YARD_CAMP_PROOF_MUTATION: mutation },
		expect: "counterexample" as const,
		label: mutation,
		fails: `FAIL ${obligation}: sat`,
	})),
]);
