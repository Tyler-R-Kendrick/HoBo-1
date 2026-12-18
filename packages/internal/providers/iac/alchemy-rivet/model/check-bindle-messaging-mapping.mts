import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "BindleMessagingMapping.tla"), "utf8");
const config = readFileSync(join(root, "BindleMessagingMapping.cfg"), "utf8");
const scratch = mkdtempSync(
	join(tmpdir(), "hobo-bindle-messaging-mapping-model-"),
);

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "BindleMessagingMapping");

try {
	check("BindleMessagingMapping", model, config);
	const cases = [
		[
			String.raw`/\ ~mapped /\ declared = actual /\ registryMatches /\ graphMatches`,
			String.raw`/\ ~mapped /\ registryMatches /\ graphMatches`,
			"GrantAgreement",
		],
		[
			String.raw`/\ ~mapped /\ declared = actual /\ registryMatches /\ graphMatches`,
			String.raw`/\ ~mapped /\ declared = actual /\ graphMatches`,
			"RegistryAgreement",
		],
		[
			String.raw`/\ ~mapped /\ declared = actual /\ registryMatches /\ graphMatches`,
			String.raw`/\ ~mapped /\ declared = actual /\ registryMatches`,
			"GraphAgreement",
		],
		[
			String.raw`/\ mapped' = TRUE /\ physical' = 1`,
			String.raw`/\ mapped' = TRUE /\ physical' = 0`,
			"OnePhysicalResource",
		],
		[
			`bound' = {"application", "topic", "queue"}`,
			`bound' = {"application", "topic"}`,
			"CompleteBindings",
		],
	] as const;
	for (const [index, [before, after, invariant]] of cases.entries()) {
		check(
			`BindleMessagingMutation${index}`,
			mutate(before, after),
			config,
			invariant,
		);
	}
	check(
		"BindleMessagingWitness",
		model,
		`${config}\nINVARIANT WitnessMapped\n`,
		"WitnessMapped",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
