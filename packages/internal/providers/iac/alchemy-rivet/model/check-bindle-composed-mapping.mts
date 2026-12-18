import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "BindleComposedMapping.tla"), "utf8");
const config = readFileSync(join(root, "BindleComposedMapping.cfg"), "utf8");
const scratch = mkdtempSync(
	join(tmpdir(), "hobo-bindle-composed-mapping-model-"),
);

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "BindleComposedMapping");

try {
	check("BindleComposedMapping", model, config);
	const cases = [
		[
			String.raw`/\ ~mapped /\ declared = captured /\ registryMatches /\ graphMatches`,
			String.raw`/\ ~mapped /\ registryMatches /\ graphMatches`,
			"GrantAgreement",
		],
		[
			String.raw`/\ ~mapped /\ declared = captured /\ registryMatches /\ graphMatches`,
			String.raw`/\ ~mapped /\ declared = captured /\ graphMatches`,
			"RegistryAgreement",
		],
		[
			String.raw`/\ ~mapped /\ declared = captured /\ registryMatches /\ graphMatches`,
			String.raw`/\ ~mapped /\ declared = captured /\ registryMatches`,
			"GraphAgreement",
		],
		[
			String.raw`/\ mapped' = TRUE /\ physical' = 1`,
			String.raw`/\ mapped' = TRUE /\ physical' = 0`,
			"OnePhysicalResource",
		],
		[
			String.raw`bound' = {"application"} \cup captured`,
			`bound' = {"application"}`,
			"CompleteBindings",
		],
		[
			`claim' = captured`,
			String.raw`claim' = captured \ {"topic"}`,
			"ClaimAgreement",
		],
		[
			`claim' = captured`,
			String.raw`claim' = captured \ {"queue"}`,
			"ClaimAgreement",
		],
		[
			String.raw`/\ (mode # "topicless" \/ "topic" \notin captured)`,
			String.raw`/\ TRUE`,
			"TopiclessExcludesTopics",
		],
	] as const;
	for (const [index, [before, after, invariant]] of cases.entries()) {
		check(
			`BindleComposedMutation${index}`,
			mutate(before, after),
			config,
			invariant,
		);
	}
	for (const [index, invariant] of [
		"WitnessData",
		"WitnessTopicless",
		"WitnessTopiclessKv",
		"WitnessWithoutData",
		"WitnessWithoutQueue",
		"WitnessWithoutTopic",
		"WitnessKv",
		"WitnessWithoutKv",
		"WitnessSchedule",
		"WitnessAllFour",
		"WitnessJob",
		"WitnessWithoutJob",
		"WitnessBucket",
		"WitnessWithoutBucket",
	].entries())
		check(
			`BindleComposedWitness${index}`,
			model,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
