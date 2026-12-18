import { fileURLToPath } from "node:url";
import { checkProofs } from "../../../../scripts/checks/z3-proof.mts";

await checkProofs([
	{ proof: fileURLToPath(new URL("../proof/session.mts", import.meta.url)) },
]);
