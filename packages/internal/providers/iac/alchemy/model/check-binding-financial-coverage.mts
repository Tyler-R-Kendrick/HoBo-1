import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "BindingFinancialCoverage.tla"), "utf8");
const config = readFileSync(join(root, "BindingFinancialCoverage.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-binding-coverage-"));
const check = createModelCheck(scratch, "BindingFinancialCoverage");
try {
	check("BindingFinancialCoverage", model, config);
	const guard = String.raw`observed # declared \/ ~matching \/ collision`;
	const mutations = [
		[guard, String.raw`FALSE \/ ~matching \/ collision`, "CompleteCoverage"],
		[
			guard,
			String.raw`observed # declared \/ FALSE \/ collision`,
			"CompleteCoverage",
		],
		[
			guard,
			String.raw`observed # declared \/ ~matching \/ FALSE`,
			"CompleteCoverage",
		],
		["ELSE IF ~verified THEN", "ELSE IF FALSE THEN", "CompleteCoverage"],
		[
			String.raw`~ownerPriced \/ ~(separate \subseteq priced)`,
			String.raw`FALSE \/ ~(separate \subseteq priced)`,
			"QuotedCoverage",
		],
		[
			String.raw`~ownerPriced \/ ~(separate \subseteq priced)`,
			String.raw`~ownerPriced \/ FALSE`,
			"QuotedCoverage",
		],
	] as const;
	for (const [index, [before, after, invariant]] of mutations.entries()) {
		if (model.split(before).length !== 2)
			throw new Error("model mutation target changed");
		check(
			`BindingFinancialCoverageMutation${index}`,
			model.replace(before, after),
			config,
			invariant,
		);
	}
	for (const invariant of [
		"MissingWitness",
		"UnverifiedWitness",
		"UnavailableWitness",
		"IncludedWitness",
		"SeparateWitness",
	])
		check(
			`BindingFinancialCoverage${invariant}`,
			model,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
