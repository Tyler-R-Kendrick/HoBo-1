import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "TopicInterfaceOutcome.tla"), "utf8");
const config = readFileSync(join(root, "TopicInterfaceOutcome.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-object-wit-model-"));

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "TopicInterfaceOutcome");

try {
	check("TopicInterfaceOutcome", model, config);
	check(
		"TopicInterfaceFalseRejectionMutation",
		mutate('result\' = "unknown"', 'result\' = "invalid-request"'),
		config,
		"NoFalseInvalid",
	);
	check(
		"TopicInterfaceWitnessUnavailable",
		model,
		`${config}\nINVARIANT WitnessUnavailable\n`,
		"WitnessUnavailable",
	);
	check(
		"TopicInterfaceWitnessUnknown",
		model,
		`${config}\nINVARIANT WitnessUnknownCommitted\n`,
		"WitnessUnknownCommitted",
	);
	check(
		"TopicInterfaceOutcomeWitnessPriorCommit",
		model,
		`${config}\nINVARIANT WitnessInvalidAfterPriorCommit\n`,
		"WitnessInvalidAfterPriorCommit",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
