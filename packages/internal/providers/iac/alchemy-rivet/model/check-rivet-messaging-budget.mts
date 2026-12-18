import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "RivetMessagingBudget.tla"), "utf8");
const config = readFileSync(join(root, "RivetMessagingBudget.cfg"), "utf8");
const scratch = mkdtempSync(
	join(tmpdir(), "hobo-rivet-messaging-budget-model-"),
);

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "RivetMessagingBudget");

try {
	check("RivetMessagingBudget", model, config);
	const cases = [
		[
			String.raw`/\ phase = "new" /\ Valid`,
			String.raw`/\ phase = "new"`,
			"MappingRequiresAttestation",
		],
		[
			String.raw`/\ mode = "budget" /\ supplied /\ covered`,
			String.raw`/\ mode = "budget" /\ supplied`,
			"BudgetRequiresCompleteModel",
		],
		[
			String.raw`/\ mode = "unpriced" /\ ~supplied /\ policy`,
			String.raw`/\ mode = "unpriced" /\ policy`,
			"UnpricedRequiresPolicyAndNoModel",
		],
		[
			String.raw`/\ mode = "unpriced" /\ ~supplied /\ policy`,
			String.raw`/\ mode = "unpriced" /\ ~supplied`,
			"UnpricedRequiresPolicyAndNoModel",
		],
	] as const;
	for (const [index, [before, after, invariant]] of cases.entries())
		check(
			`RivetBudgetMutation${index}`,
			mutate(before, after),
			config,
			invariant,
		);
	for (const [index, invariant] of [
		"WitnessBudget",
		"WitnessUnpriced",
		"WitnessIncompleteRejection",
	].entries())
		check(
			`RivetBudgetWitness${index}`,
			model,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
