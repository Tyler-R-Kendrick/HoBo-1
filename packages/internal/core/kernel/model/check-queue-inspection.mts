import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "QueueInspection.tla"), "utf8");
const config = readFileSync(join(root, "QueueInspection.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-queue-inspection-model-"));

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "QueueInspection");

try {
	check("QueueInspection", model, config);
	const cases = [
		[
			String.raw`/\ phase = "reading" /\ authorized /\ revision = snapshot`,
			String.raw`/\ phase = "reading" /\ revision = snapshot`,
			"NoUnauthorizedDisclosure",
		],
		[
			String.raw`/\ phase = "reading" /\ authorized /\ revision = snapshot`,
			String.raw`/\ phase = "reading" /\ authorized`,
			"NoStaleDisclosure",
		],
	] as const;
	for (const [index, [before, after, invariant]] of cases.entries()) {
		check(
			`InspectionMutation${index}`,
			mutate(before, after),
			config,
			invariant,
		);
	}
	for (const witness of ["NeverAvailable", "NeverUnknown"]) {
		check(
			`InspectionWitness${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
