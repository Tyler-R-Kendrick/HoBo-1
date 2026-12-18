import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "AwsBatchJobSources.tla"), "utf8");
const config = readFileSync(join(root, "AwsBatchJobSources.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-batch-job-sources-model-"));

const check = createModelCheck(scratch, "AwsBatchJobSources");

try {
	check("AwsBatchJobSources", model, config);
	check(
		"AwsBatchJobSourcesWitness",
		model,
		`${config}\nINVARIANT WitnessBound\n`,
		"WitnessBound",
	);
	const target = String.raw`/\ phase = "unbound" /\ Exact /\ phase' = "bound"`;
	if (model.split(target).length !== 2)
		throw new Error("model mutation target changed");
	check(
		"AwsBatchJobSourcesMutation",
		model.replace(target, String.raw`/\ phase = "unbound" /\ phase' = "bound"`),
		config,
		"ExactBinding",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
