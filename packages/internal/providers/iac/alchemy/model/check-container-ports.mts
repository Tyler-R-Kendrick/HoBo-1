import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "ContainerPorts.tla"), "utf8");
const config = readFileSync(join(root, "ContainerPorts.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-container-ports-"));
const check = createModelCheck(scratch, "ContainerPorts");
try {
	check("ContainerPorts", model, config);
	const guard = String.raw`/\ ~mapped /\ NonEmpty /\ Private /\ Unique`;
	if (model.split(guard).length !== 2) throw new Error("model guard changed");
	for (const [index, replacement] of [
		String.raw`/\ ~mapped /\ TRUE /\ Private /\ Unique`,
		String.raw`/\ ~mapped /\ NonEmpty /\ TRUE /\ Unique`,
		String.raw`/\ ~mapped /\ NonEmpty /\ Private /\ TRUE`,
	].entries())
		check(
			`ContainerPortsGuard${index}`,
			model.replace(guard, replacement),
			config,
			"SafeMapping",
		);
	const assignment = "output' = declared";
	if (model.split(assignment).length !== 2)
		throw new Error("model output changed");
	check(
		"ContainerPortsDropped",
		model.replace(
			assignment,
			`output' = [name \\in Names |-> IF name = "metrics" THEN Absent ELSE declared[name]]`,
		),
		config,
		"SafeMapping",
	);
	check(
		"ContainerPortsWitness",
		model,
		`${config}\nINVARIANT WitnessTwoPorts\n`,
		"WitnessTwoPorts",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
