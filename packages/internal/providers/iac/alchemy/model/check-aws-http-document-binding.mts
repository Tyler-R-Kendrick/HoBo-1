import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "AwsHttpDocumentBinding.tla"), "utf8");
const config = readFileSync(join(root, "AwsHttpDocumentBinding.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-aws-http-document-model-"));

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "AwsHttpDocumentBinding");

try {
	check("AwsHttpDocumentBinding", model, config);
	const cases = [
		[
			String.raw`/\ state = "idle" /\ table = "mapped" /\ granted /\ authorized /\ active`,
			String.raw`/\ state = "idle" /\ granted /\ authorized /\ active`,
			"BoundAndGranted",
		],
		[
			String.raw`/\ state = "idle" /\ table = "mapped" /\ granted /\ authorized /\ active`,
			String.raw`/\ state = "idle" /\ table = "mapped" /\ authorized /\ active`,
			"BoundAndGranted",
		],
		[
			String.raw`/\ state = "pending" /\ authorized /\ active`,
			String.raw`/\ state = "pending"`,
			"NoDisclosureAfterRevocation",
		],
	] as const;
	for (const [index, [before, after, invariant]] of cases.entries())
		check(
			`AwsHttpDocumentMutation${index}`,
			mutate(before, after),
			config,
			invariant,
		);
	for (const witness of [
		"WitnessSuccess",
		"WitnessUnknownWrite",
		"WitnessUnavailableRead",
	])
		check(
			`AwsHttpDocument${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
