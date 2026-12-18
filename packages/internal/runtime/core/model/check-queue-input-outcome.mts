import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "QueueInputOutcome.tla"), "utf8");
const config = readFileSync(join(root, "QueueInputOutcome.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-object-wit-model-"));

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "QueueInputOutcome");

try {
	check("QueueInputOutcome", model, config);
	check(
		"QueueInputFalseRejectionMutation",
		mutate('result\' = "unknown"', 'result\' = "invalid-request"'),
		config,
		"NoFalseInvalid",
	);
	check(
		"QueueInputWitnessInvalid",
		model,
		`${config}\nINVARIANT WitnessInvalid\n`,
		"WitnessInvalid",
	);
	check(
		"QueueInputWitnessUnknown",
		model,
		`${config}\nINVARIANT WitnessUnknownCommitted\n`,
		"WitnessUnknownCommitted",
	);
	check(
		"QueueInputOutcomeWitnessPriorCommit",
		model,
		`${config}\nINVARIANT WitnessInvalidAfterPriorCommit\n`,
		"WitnessInvalidAfterPriorCommit",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
