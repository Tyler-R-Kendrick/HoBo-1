import { fileURLToPath } from "node:url";
import { checkProofs, mutants } from "../../../../scripts/checks/z3-proof.mts";

const proof = fileURLToPath(new URL("../proof/recovery.mts", import.meta.url));
await checkProofs(
	[
		{ proof },
		...mutants(
			proof,
			"RECOVERY_MUTATION",
			[
				"lease",
				"adopted",
				"migration",
				"schema",
				"retention",
				"ceil1000000000",
				"ceil3600000",
				"route",
				"reauthorize",
				"epoch",
				"cas",
				"exclusive",
				"staged",
			],
			(label) => `FAIL ${label} `,
		),
	],
	{ unset: ["RECOVERY_MUTATION"] },
);
