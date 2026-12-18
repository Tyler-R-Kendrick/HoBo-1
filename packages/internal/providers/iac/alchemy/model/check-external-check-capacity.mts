import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "ExternalCheckCapacity.tla"), "utf8");
const config = readFileSync(join(root, "ExternalCheckCapacity.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-external-check-capacity-"));
const check = createModelCheck(scratch, "ExternalCheckCapacity");
try {
	check("ExternalCheckCapacity", model, config);
	const guard = String.raw`/\ timedOut' = TRUE /\ UNCHANGED <<active, slot>>`;
	if (model.split(guard).length !== 2) throw new Error("timeout guard changed");
	check(
		"ExternalCheckCapacityMutation",
		model.replace(
			guard,
			String.raw`/\ timedOut' = TRUE /\ slot' = FALSE /\ UNCHANGED active`,
		),
		config,
		"Capacity",
	);
	check(
		"ExternalCheckCapacityWitness",
		model,
		`${config}\nINVARIANT TimeoutWitness\n`,
		"TimeoutWitness",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
