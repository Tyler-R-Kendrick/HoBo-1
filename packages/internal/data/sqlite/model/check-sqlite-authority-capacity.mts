import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "SqliteAuthorityCapacity.tla"), "utf8");
const config = readFileSync(join(root, "SqliteAuthorityCapacity.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-sqlite-document-model-"));

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "SqliteAuthorityCapacity");

try {
	check("SqliteAuthorityCapacity", model, config);
	const cases = [
		[
			String.raw`/\ occupied < Limit`,
			String.raw`/\ occupied <= Limit`,
			"TypeOK",
		],
		[
			String.raw`/\ UNCHANGED <<occupied, providers>>`,
			String.raw`/\ occupied' = occupied - 1 /\ UNCHANGED <<providers>>`,
			"Accounting",
		],
	] as const;
	for (const [index, [before, after, invariant]] of cases.entries())
		check(
			`SqliteAuthorityMutation${index}`,
			mutate(before, after),
			config,
			invariant,
		);
	for (const [index, invariant] of [
		"WitnessPending",
		"WitnessSaturation",
		"WitnessPendingSaturation",
	].entries())
		check(
			`SqliteAuthorityWitness${index}`,
			model,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
