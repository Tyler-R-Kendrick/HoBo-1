import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "AwsHttpTopicBinding.tla"), "utf8");
const config = readFileSync(join(root, "AwsHttpTopicBinding.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-aws-http-topic-model-"));

const check = createModelCheck(scratch, "AwsHttpTopicBinding");

try {
	check("AwsHttpTopicBinding", model, config);
	for (const witness of ["WitnessCommitted", "WitnessUnknown"])
		check(
			`AwsHttpTopicBinding${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
	const target = String.raw`/\ state = "idle" /\ table = "mapped" /\ topic = "mapped" /\ authorized /\ active`;
	if (model.split(target).length !== 2)
		throw new Error("model mutation target changed");
	for (const [index, replacement] of [
		String.raw`/\ state = "idle" /\ topic = "mapped" /\ authorized /\ active`,
		String.raw`/\ state = "idle" /\ table = "mapped" /\ authorized /\ active`,
	].entries())
		check(
			`AwsHttpTopicMutation${index}`,
			model.replace(target, replacement),
			config,
			"ExactBoundDispatch",
		);
	const response = String.raw`/\ state = "pending" /\ table = "mapped" /\ topic = "mapped" /\ authorized /\ active`;
	if (model.split(response).length !== 2)
		throw new Error("response mutation target changed");
	check(
		"AwsHttpTopicResponseMutation",
		model.replace(response, String.raw`/\ state = "pending"`),
		config,
		"NoDisclosureAfterRevocation",
	);
	for (const [index, replacement] of [
		String.raw`/\ state = "pending" /\ topic = "mapped" /\ authorized /\ active`,
		String.raw`/\ state = "pending" /\ table = "mapped" /\ authorized /\ active`,
	].entries())
		check(
			`AwsHttpTopicResponseIdentityMutation${index}`,
			model.replace(response, replacement),
			config,
			"NoDisclosureAfterRevocation",
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
