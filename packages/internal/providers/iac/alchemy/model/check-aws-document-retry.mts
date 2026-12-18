import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "AwsDocumentRetry.tla"), "utf8");
const config = readFileSync(join(root, "AwsDocumentRetry.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-aws-document-retry-model-"));

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "AwsDocumentRetry");

try {
	check("AwsDocumentRetry", model, config);
	const cases = [
		[
			String.raw`THEN /\ value' = value /\ tokenSeen' = TRUE`,
			String.raw`THEN /\ value' = 1 /\ tokenSeen' = TRUE`,
			"NoReapply",
		],
		[
			String.raw`THEN /\ value' = 1 /\ tokenSeen' = TRUE`,
			String.raw`THEN /\ value' = 1 /\ tokenSeen' = FALSE`,
			"SuccessWasApplied",
		],
		[
			String.raw`/\ IF tokenSeen`,
			String.raw`/\ IF FALSE`,
			"ExistsWasNotApplied",
		],
	] as const;
	for (const [index, [before, after, invariant]] of cases.entries())
		check(
			`AwsDocumentRetryMutation${index}`,
			mutate(before, after),
			config,
			invariant,
		);
	for (const witness of [
		"WitnessUnknownApplied",
		"WitnessConcurrentRetry",
		"WitnessExists",
	])
		check(
			`AwsDocumentRetry${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
