import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "QueueSnapshotTime.tla"), "utf8");
const config = readFileSync(join(root, "QueueSnapshotTime.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-queue-snapshot-time-model-"));

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "QueueSnapshotTime");

try {
	check("QueueSnapshotTime", model, config);
	const cases = [
		[
			String.raw`Expires[m] <= snapshot /\ m > cursor`,
			String.raw`Expires[m] <= clock /\ m > cursor`,
			"SnapshotOnly",
		],
	] as const;
	for (const [index, [before, after, invariant]] of cases.entries()) {
		check(
			`SnapshotTimeMutation${index}`,
			mutate(before, after),
			config,
			invariant,
		);
	}
	for (const witness of ["NeverAdvance", "NeverRead"]) {
		check(
			`SnapshotTimeWitness${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
