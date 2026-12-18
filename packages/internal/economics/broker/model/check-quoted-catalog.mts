import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "QuotedCatalog.tla"), "utf8");
const config = readFileSync(join(root, "QuotedCatalog.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-quoted-catalog-model-"));

const check = createModelCheck(scratch, "QuotedCatalog");

try {
	check("QuotedCatalog", model, config);
	const mutations = [
		[
			String.raw`/\ authority /\ quote /\ attested /\ bound /\ affordable`,
			String.raw`/\ quote /\ attested /\ bound /\ affordable`,
			"SelectedAttested",
		],
		[
			String.raw`/\ authority /\ quote /\ attested /\ bound /\ affordable`,
			String.raw`/\ authority /\ attested /\ bound /\ affordable`,
			"SelectedAttested",
		],
		[
			String.raw`/\ authority /\ quote /\ attested /\ bound /\ affordable`,
			String.raw`/\ authority /\ quote /\ bound /\ affordable`,
			"SelectedAttested",
		],
		[
			String.raw`/\ authority /\ quote /\ attested /\ bound /\ affordable`,
			String.raw`/\ authority /\ quote /\ attested /\ affordable`,
			"SelectedBound",
		],
		[
			String.raw`/\ authority /\ quote /\ attested /\ bound /\ affordable`,
			String.raw`/\ authority /\ quote /\ attested /\ bound`,
			"SelectedAffordable",
		],
		[
			`disclosure' = IF catalog = "incomplete" THEN "unknown" ELSE catalog`,
			`disclosure' = "priced"`,
			"UnknownDisclosed",
		],
	] as const;
	for (const [index, [before, after, invariant]] of mutations.entries()) {
		if (model.split(before).length !== 2)
			throw new Error("model mutation target changed");
		check(
			`QuotedCatalogMutation${index}`,
			model.replace(before, after),
			`SPECIFICATION Spec\nCHECK_DEADLOCK FALSE\nINVARIANT ${invariant}\n`,
			invariant,
		);
	}
	for (const [index, invariant] of [
		"WitnessUnknownSelected",
		"WitnessUnknownRejected",
		"WitnessPricedSelected",
		"WitnessIncompleteSelected",
	].entries())
		check(
			`QuotedCatalogWitness${index}`,
			model,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
