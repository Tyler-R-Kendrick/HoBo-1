import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "AwsRolloutStrategy.tla"), "utf8");
const config = readFileSync(join(root, "AwsRolloutStrategy.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-rollout-strategy-model-"));
const check = createModelCheck(scratch, "AwsRolloutStrategy");
try {
	check("AwsRolloutStrategy", model, config);
	const original = String.raw`/\ ~mapped /\ selected /\ Valid /\ ~grants /\ ~dependencies`;
	if (model.split(original).length !== 2)
		throw new Error("model mutation target changed");
	const mutations = [
		String.raw`/\ ~mapped /\ TRUE /\ Valid /\ ~grants /\ ~dependencies`,
		String.raw`/\ ~mapped /\ selected /\ TRUE /\ ~grants /\ ~dependencies`,
		String.raw`/\ ~mapped /\ selected /\ Valid /\ TRUE /\ ~dependencies`,
		String.raw`/\ ~mapped /\ selected /\ Valid /\ ~grants /\ TRUE`,
	];
	for (const [index, replacement] of mutations.entries())
		check(
			`AwsRolloutMutation${index}`,
			model.replace(original, replacement),
			config,
			"SafeMapping",
		);
	check(
		"AwsRolloutWitness",
		model,
		`${config}\nINVARIANT WitnessMapped\n`,
		"WitnessMapped",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
