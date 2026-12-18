import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "WebSocketAdmission.tla"), "utf8");
const config = readFileSync(join(root, "WebSocketAdmission.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-websocket-admission-model-"));

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "WebSocketAdmission");

try {
	check("WebSocketAdmission", model, config);
	check(
		"WebSocketAdmissionCapacityMutation",
		mutate(
			String.raw`/\ reserved = "none" /\ active = "none" /\ h \notin used`,
			String.raw`/\ reserved = "none" /\ h \notin used`,
		),
		config,
		"Capacity",
	);
	check(
		"WebSocketAdmissionReleaseMutation",
		mutate(
			String.raw`Release(h) == /\ h = reserved`,
			String.raw`Release(h) == /\ h \in Handles`,
		),
		config,
		"NoStaleRelease",
	);
	check(
		"WebSocketAdmissionActivateMutation",
		mutate(
			String.raw`Activate(h) == /\ h = reserved`,
			String.raw`Activate(h) == /\ h \in Handles`,
		),
		config,
		"NoStaleActivation",
	);
	for (const witness of [
		"WitnessAdmission",
		"WitnessFailure",
		"WitnessReuse",
	]) {
		check(
			`WebSocketAdmission${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
