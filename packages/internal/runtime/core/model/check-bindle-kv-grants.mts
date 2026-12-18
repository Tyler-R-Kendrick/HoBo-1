import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "BindleKvGrants.tla"), "utf8");
const config = readFileSync(join(root, "BindleKvGrants.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-bindle-kv-grants-model-"));

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "BindleKvGrants");

try {
	check("BindleKvGrants", model, config);
	const cases = [
		[
			String.raw`IF store \in edges THEN declared[store] ELSE {}`,
			"declared[store]",
			"NoUndeclaredStore",
		],
		[
			String.raw`IF store \in edges THEN declared[store] ELSE {}`,
			String.raw`IF store \in edges THEN Verbs ELSE {}`,
			"NoBroadenedGrant",
		],
		[
			String.raw`IF store \in edges THEN declared[store] ELSE {}`,
			"{}",
			"CompleteCapture",
		],
	] as const;
	for (const [index, [before, after, invariant]] of cases.entries()) {
		check(
			`BindleKvGrantsMutation${index}`,
			mutate(before, after),
			config,
			invariant,
		);
	}
	check(
		"BindleKvGrantsWitnessCapture",
		model,
		`${config}\nINVARIANT WitnessCapture\n`,
		"WitnessCapture",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
