import { fileURLToPath } from "node:url";
import { checkProofs } from "../../../../scripts/checks/z3-proof.mts";

await checkProofs([
	{ proof: fileURLToPath(new URL("../proof/duration.mts", import.meta.url)) },
	{
		proof: fileURLToPath(
			new URL("../proof/duration-main.mts", import.meta.url),
		),
	},
]);
