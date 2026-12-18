import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "FlagshipTargeting.tla"), "utf8");
const config = readFileSync(join(root, "FlagshipTargeting.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-flagship-targeting-model-"));
function mutate(before: string, after: string) {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}
const check = createModelCheck(scratch, "FlagshipTargeting");
try {
	check("FlagshipTargeting", model, config);
	const choice = String.raw`selected' = IF ~enabled \/ Eligible = {} THEN NoRule ELSE Winner`;
	check(
		"FlagshipTargetingOrderMutation",
		mutate(
			choice,
			String.raw`selected' = IF ~enabled \/ Eligible = {} THEN NoRule ELSE CHOOSE r \in Eligible : \A other \in Eligible : priority[r] >= priority[other]`,
		),
		config,
		"CorrectSelection",
	);
	check(
		"FlagshipTargetingDisabledMutation",
		mutate(choice, `selected' = IF Eligible = {} THEN NoRule ELSE Winner`),
		config,
		"CorrectSelection",
	);
	check(
		"FlagshipTargetingDefaultMutation",
		mutate(
			`result' = IF selected' = NoRule THEN defaultValue ELSE values[selected']`,
			`result' = IF selected' = NoRule THEN ~defaultValue ELSE values[selected']`,
		),
		config,
		"CorrectValue",
	);
	for (const invariant of [
		"FirstRuleWitness",
		"SecondRuleWitness",
		"DefaultWitness",
		"DisabledWitness",
	])
		check(
			`FlagshipTargeting${invariant}`,
			model,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
