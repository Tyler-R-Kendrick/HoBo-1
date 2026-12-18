import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "SqliteDocumentExecutor.tla"), "utf8");
const config = readFileSync(join(root, "SqliteDocumentExecutor.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-sqlite-document-model-"));

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "SqliteDocumentExecutor");

try {
	check("SqliteDocumentExecutor", model, config);
	const cases = [
		[
			String.raw`/\ outcome[c] = "none" /\ ~active[c] /\ authorized`,
			String.raw`/\ outcome[c] = "none" /\ ~active[c]`,
			"EffectRequiresAuthorization",
		],
		[
			String.raw`Cardinality({x \in Calls : slot[x]}) < Limit`,
			String.raw`Cardinality({x \in Calls : slot[x]}) <= Limit`,
			"Bounded",
		],
		[
			String.raw`committed[c] /\ authorized /\ ~expired[c] THEN "ok"`,
			String.raw`committed[c] /\ ~expired[c] THEN "ok"`,
			"DisclosureRequiresCommitAndAuthorization",
		],
		[
			String.raw`/\ outcome' = [outcome EXCEPT ![c] = "unknown"]
              /\ UNCHANGED <<active, slot, committed, authorized, startedAuthorized, disclosedAuthorized,
                             expired, startedInTime, disclosedInTime>>`,
			String.raw`/\ outcome' = [outcome EXCEPT ![c] = "unknown"]
              /\ slot' = [slot EXCEPT ![c] = FALSE]
              /\ UNCHANGED <<active, committed, authorized, startedAuthorized, disclosedAuthorized,
                             expired, startedInTime, disclosedInTime>>`,
			"TimeoutKeepsSlot",
		],
		[
			String.raw`/\ ~active[c] /\ authorized /\ ~expired[c]`,
			String.raw`/\ ~active[c] /\ authorized`,
			"DispatchBeforeDeadline",
		],
		[
			String.raw`committed[c] /\ authorized /\ ~expired[c] THEN "ok"`,
			String.raw`committed[c] /\ authorized THEN "ok"`,
			"DisclosureBeforeDeadline",
		],
	] as const;
	for (const [index, [before, after, invariant]] of cases.entries())
		check(
			`SqliteDocumentMutation${index}`,
			mutate(before, after),
			config,
			invariant,
		);
	for (const [index, invariant] of [
		"WitnessLateCommit",
		"WitnessSuccess",
		"WitnessRevoked",
		"WitnessExpiredBeforeDispatch",
		"WitnessExpiredWrite",
	].entries())
		check(
			`SqliteDocumentWitness${index}`,
			model,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
