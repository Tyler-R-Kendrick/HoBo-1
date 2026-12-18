import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "JobSubmission.tla"), "utf8");
const config = readFileSync(join(root, "JobSubmission.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-job-submission-model-"));

const check = createModelCheck(scratch, "JobSubmission");

try {
	check("JobSubmission", model, config);
	for (const witness of [
		"WitnessAccepted",
		"WitnessRejected",
		"WitnessUnknownAccepted",
		"WitnessUnknownNotAccepted",
	])
		check(
			`JobSubmission${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
	const target = String.raw`/\ state = "pending" /\ providerAccepted /\ authorized /\ active`;
	if (model.split(target).length !== 2)
		throw new Error("model mutation target changed");
	check(
		"JobSubmissionMutation",
		model.replace(
			target,
			String.raw`/\ state = "pending" /\ authorized /\ active`,
		),
		config,
		"AcceptedMeansProviderAccepted",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
