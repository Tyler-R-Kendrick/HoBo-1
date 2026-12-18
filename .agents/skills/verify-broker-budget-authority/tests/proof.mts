import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkProofs } from "../../../../scripts/checks/z3-proof.mts";

const skillRoot = fileURLToPath(new URL("..", import.meta.url));

await checkProofs(
	[
		"broker_induction.mts",
		"scope_induction.mts",
		"authorization_induction.mts",
	].map((name) => ({ proof: path.join(skillRoot, "proof", name) })),
	{
		unset: [
			"BROKER_PROOF_MUTATION",
			"BROKER_SCOPE_PROOF_MUTATION",
			"BROKER_QUOTE_PROOF_MUTATION",
		],
	},
);
