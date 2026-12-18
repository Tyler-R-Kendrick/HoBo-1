import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "AwsSharedTopicBinding.tla"), "utf8");
const config = readFileSync(join(root, "AwsSharedTopicBinding.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-aws-shared-topic-model-"));

const check = createModelCheck(scratch, "AwsSharedTopicBinding");

try {
	check("AwsSharedTopicBinding", model, config);
	check(
		"AwsSharedTopicBindingWitness",
		model,
		`${config}\nINVARIANT WitnessBound\n`,
		"WitnessBound",
	);
	for (const witness of ["WitnessSource", "WitnessDirect"])
		check(
			`AwsSharedTopicBinding${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
	const target = String.raw`/\ ~bound /\ tableMatch /\ semanticsMatch /\ epochsMatch /\ membersMatch /\ topicsMatch`;
	if (model.split(target).length !== 2)
		throw new Error("model mutation target changed");
	for (const [index, guard] of [
		"tableMatch",
		"semanticsMatch",
		"epochsMatch",
		"membersMatch",
		"topicsMatch",
	].entries()) {
		const removed = target.replace(` /\\ ${guard}`, "");
		check(
			`AwsSharedTopicMutation${index}`,
			model.replace(target, removed),
			config,
			"ExactSharedBus",
		);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
