import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "AwsBatchJobSource.tla"), "utf8");
const config = readFileSync(join(root, "AwsBatchJobSource.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-batch-job-source-model-"));

const check = createModelCheck(scratch, "AwsBatchJobSource");

try {
	check("AwsBatchJobSource", model, config);
	for (const witness of ["WitnessCompleted", "WitnessFailed", "WitnessInvalid"])
		check(
			`AwsBatchJobSource${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
	const target = String.raw`/\ phase = "bound" /\ imageMatches /\ fence /\ phase' = "deployed"`;
	if (model.split(target).length !== 2)
		throw new Error("model mutation target changed");
	check(
		"AwsBatchJobSourceMutation",
		model.replace(
			target,
			String.raw`/\ phase = "bound" /\ phase' = "deployed"`,
		),
		config,
		"VerifiedDeployment",
	);
	const start = String.raw`/\ phase = "deployed" /\ inputValid /\ phase' = "running"`;
	if (model.split(start).length !== 2)
		throw new Error("start mutation target changed");
	check(
		"AwsBatchJobInputMutation",
		model.replace(
			start,
			String.raw`/\ phase = "deployed" /\ phase' = "running"`,
		),
		config,
		"ValidInputOnly",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
