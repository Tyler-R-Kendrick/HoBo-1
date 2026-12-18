import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "YardQuoteEnumeration.tla"), "utf8");
const config = readFileSync(join(root, "YardQuoteEnumeration.cfg"), "utf8");
const scratch = mkdtempSync(
	join(tmpdir(), "hobo-yard-quote-enumeration-model-"),
);

const check = createModelCheck(scratch, "YardQuoteEnumeration");

try {
	check("YardQuoteEnumeration", model, config);
	for (const [index, [before, after, invariant]] of [
		["Cardinality(first) * Cardinality(second) <= Limit", "TRUE", "Bounded"],
		[
			String.raw`plans' = first \X second`,
			String.raw`plans' = {CHOOSE p \in first \X second: TRUE}`,
			"Complete",
		],
		[
			String.raw`Reject == /\ phase = "ready"
          /\ Cardinality(first) * Cardinality(second) > Limit`,
			String.raw`Reject == /\ phase = "ready"
          /\ TRUE`,
			"NoFalseRejection",
		],
	].entries()) {
		if (model.split(before).length !== 2)
			throw new Error("model mutation target changed");
		check(
			`YardQuoteEnumerationMutation${index}`,
			model.replace(before, after),
			`SPECIFICATION Spec\nCHECK_DEADLOCK FALSE\nCONSTANTS Choices = {"a", "b", "c"}\n          Limit = 4\nINVARIANT ${invariant}\n`,
			invariant,
		);
	}
	for (const [index, invariant] of [
		"WitnessEnumeration",
		"WitnessOverflow",
	].entries())
		check(
			`YardQuoteEnumerationWitness${index}`,
			model,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
