import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "AwsJobDependency.tla"), "utf8");
const config = readFileSync(join(root, "AwsJobDependency.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-job-dependency-model-"));

const check = createModelCheck(scratch, "AwsJobDependency");

try {
	check("AwsJobDependency", model, config);
	for (const witness of ["WitnessCompleted", "WitnessUnknown"])
		check(
			`AwsJobDependency${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
	for (const [target, replacement, invariant, name] of [
		[
			String.raw`/\ phase = "idle" /\ identity = "mapped" /\ authorized /\ roleValid /\ active`,
			String.raw`/\ phase = "idle" /\ authorized /\ roleValid /\ active`,
			"ExactDispatch",
			"Dispatch",
		],
		[
			String.raw`/\ phase = "idle" /\ identity = "mapped" /\ authorized /\ roleValid /\ active`,
			String.raw`/\ phase = "idle" /\ identity = "mapped" /\ authorized /\ active`,
			"ExactDispatch",
			"Role",
		],
		[
			String.raw`/\ phase = "pending" /\ identity = "mapped" /\ authorized /\ active`,
			String.raw`/\ phase = "pending" /\ authorized /\ active`,
			"NoStaleDisclosure",
			"Identity",
		],
		[
			String.raw`/\ phase = "pending" /\ identity = "mapped" /\ authorized /\ active`,
			String.raw`/\ phase = "pending" /\ identity = "mapped"`,
			"NoStaleDisclosure",
			"Authorization",
		],
	] as const) {
		if (model.split(target).length !== 2)
			throw new Error("model mutation target changed");
		check(
			`AwsJobDependency${name}Mutation`,
			model.replace(target, replacement),
			config,
			invariant,
		);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
