import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "ObjectWitOutcome.tla"), "utf8");
const config = readFileSync(join(root, "ObjectWitOutcome.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-object-wit-model-"));

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "ObjectWitOutcome");

try {
	check("ObjectWitOutcome", model, config);
	check(
		"ObjectWitFalseDenialMutation",
		mutate(
			'IF op = "read" THEN "unavailable" ELSE "unknown"',
			'IF op = "read" THEN "unavailable" ELSE "denied"',
		),
		config,
		"DenialBeforeDispatch",
	);
	check(
		"ObjectWitWitnessCommit",
		model,
		`${config}\nINVARIANT WitnessUnknownCommitted\n`,
		"WitnessUnknownCommitted",
	);
	check(
		"ObjectWitWitnessRead",
		model,
		`${config}\nINVARIANT WitnessReadUnavailable\n`,
		"WitnessReadUnavailable",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
