import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertModelCheckExited,
	runBoundedModelCheck,
} from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "CatalogRoutingDisclosure.tla"), "utf8");
const config = readFileSync(join(root, "CatalogRoutingDisclosure.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-catalog-routing-model-"));
function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}
function check(
	name: string,
	source: string,
	cfg: string,
	invariant?: string,
): void {
	const path = join(scratch, name);
	writeFileSync(
		`${path}.tla`,
		source.replaceAll("CatalogRoutingDisclosure", name),
	);
	writeFileSync(`${path}.cfg`, cfg);
	const result = runBoundedModelCheck(
		[
			"-workers",
			"1",
			"-metadir",
			`${path}-states`,
			"-config",
			`${path}.cfg`,
			`${path}.tla`,
		],
		scratch,
	);
	assertModelCheckExited(result);
	const output = `${result.stdout}\n${result.stderr}`;
	if (invariant === undefined) {
		if (result.status !== 0 || !output.includes("No error has been found"))
			throw new Error(`${name} failed:\n${output}`);
		process.stdout.write(
			`${name}: ${output.match(/\d+ states generated, \d+ distinct states found/u)?.[0] ?? "checked"}\n`,
		);
		return;
	}
	if (
		result.status === 0 ||
		!output.includes(`Invariant ${invariant} is violated`)
	)
		throw new Error(`${name} did not violate ${invariant}:\n${output}`);
	process.stdout.write(`${name}: ${invariant} counterexample found\n`);
}
try {
	check("CatalogRoutingDisclosure", model, config);
	const cases = [
		[
			'budget\' = IF hosted THEN "evaluated" ELSE "not-evaluated"',
			'budget\' = "evaluated"',
			"BudgetDisclosure",
		],
		[
			'ordering\' = "specificity-priority-price"',
			'ordering\' = "price-first"',
			"OrderingDisclosure",
		],
		[
			'winner\' = IF Before("a", "b") THEN "a" ELSE "b"',
			'winner\' = "a"',
			"SelectionCorrect",
		],
		["globalClaim' = FALSE", "globalClaim' = TRUE", "GlobalClaimSound"],
		[
			'source\' = IF hosted THEN "hosting-quote" ELSE "catalog"',
			'source\' = "catalog"',
			"SourceDisclosure",
		],
		[
			'reservation\' = "not-created"',
			'reservation\' = "held"',
			"ReservationDisclosure",
		],
		[
			String.raw`unpriced' = Candidates \ known`,
			"unpriced' = {}",
			"UnpricedDisclosure",
		],
	] as const;
	for (const [index, [before, after, invariant]] of cases.entries())
		check(
			`CatalogRoutingMutation${index}`,
			mutate(before, after),
			config,
			invariant,
		);
	for (const [index, invariant] of [
		"WitnessSpecificityBeatsPrice",
		"WitnessPriorityBeatsPrice",
		"WitnessUnpriced",
		"WitnessUnpricedWinner",
		"WitnessBudgeted",
	].entries())
		check(
			`CatalogRoutingWitness${index}`,
			model,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
