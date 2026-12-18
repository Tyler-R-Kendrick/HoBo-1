import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "AwsHttpJobBinding.tla"), "utf8");
const config = readFileSync(join(root, "AwsHttpJobBinding.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-aws-http-job-model-"));

const check = createModelCheck(scratch, "AwsHttpJobBinding");

try {
	check("AwsHttpJobBinding", model, config);
	for (const witness of ["WitnessAccepted", "WitnessUnknown"])
		check(
			`AwsHttpJobBinding${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
	const target = String.raw`/\ state = "idle" /\ queue = "mapped" /\ definition = "mapped" /\ authorized /\ active`;
	if (model.split(target).length !== 2)
		throw new Error("model mutation target changed");
	for (const [index, replacement] of [
		String.raw`/\ state = "idle" /\ definition = "mapped" /\ authorized /\ active`,
		String.raw`/\ state = "idle" /\ queue = "mapped" /\ authorized /\ active`,
	].entries())
		check(
			`AwsHttpJobMutation${index}`,
			model.replace(target, replacement),
			config,
			"ExactBoundDispatch",
		);
	const response = String.raw`/\ state = "pending" /\ queue = "mapped" /\ definition = "mapped" /\ authorized /\ active`;
	if (model.split(response).length !== 2)
		throw new Error("response mutation target changed");
	check(
		"AwsHttpJobResponseMutation",
		model.replace(response, String.raw`/\ state = "pending"`),
		config,
		"NoDisclosureAfterRevocation",
	);
	for (const [index, replacement] of [
		String.raw`/\ state = "pending" /\ definition = "mapped" /\ authorized /\ active`,
		String.raw`/\ state = "pending" /\ queue = "mapped" /\ authorized /\ active`,
	].entries())
		check(
			`AwsHttpJobResponseIdentityMutation${index}`,
			model.replace(response, replacement),
			config,
			"NoDisclosureAfterRevocation",
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
