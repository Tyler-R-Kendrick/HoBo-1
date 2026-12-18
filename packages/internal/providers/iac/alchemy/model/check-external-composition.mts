import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "ExternalComposition.tla"), "utf8");
const config = readFileSync(join(root, "ExternalComposition.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-external-composition-"));
const check = createModelCheck(scratch, "ExternalComposition");
try {
	check("ExternalComposition", model, config);
	const guard = String.raw`IF names[1] # names[2] /\ types[1] # types[2] /\ trusted[1] /\ trusted[2]`;
	const mutations = [
		[
			guard,
			String.raw`IF TRUE /\ types[1] # types[2] /\ trusted[1] /\ trusted[2]`,
			"ConfigSafe",
		],
		[
			guard,
			String.raw`IF names[1] # names[2] /\ TRUE /\ trusted[1] /\ trusted[2]`,
			"ConfigSafe",
		],
		[
			guard,
			String.raw`IF names[1] # names[2] /\ types[1] # types[2] /\ TRUE`,
			"ConfigSafe",
		],
		["IF verified[index] THEN", "IF TRUE THEN", "DispatchSafe"],
	] as const;
	for (const [index, [before, after, invariant]] of mutations.entries()) {
		if (model.split(before).length !== 2)
			throw new Error("model mutation target changed");
		check(
			`ExternalCompositionMutation${index}`,
			model.replace(before, after),
			config,
			invariant,
		);
	}
	for (const invariant of [
		"MappedWitness",
		"MissingWitness",
		"InvalidWitness",
		"UnverifiedWitness",
	])
		check(
			`ExternalComposition${invariant}`,
			model,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
