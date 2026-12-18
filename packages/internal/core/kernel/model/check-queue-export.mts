import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "QueueExport.tla"), "utf8");
const config = readFileSync(join(root, "QueueExport.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-queue-export-model-"));

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "QueueExport");

try {
	check("QueueExport", model, config);
	const cases = [
		[
			String.raw`/\ phase = "observed" /\ sink = "committed" /\ revision = snapshot`,
			String.raw`/\ phase = "observed" /\ revision = snapshot`,
			"NoPrematureCompletion",
		],
		[
			String.raw`/\ phase = "observed" /\ sink = "committed" /\ revision = snapshot`,
			String.raw`/\ phase = "observed" /\ sink = "committed"`,
			"NoStaleCompletion",
		],
	] as const;
	for (const [index, [before, after, invariant]] of cases.entries()) {
		check(`ExportMutation${index}`, mutate(before, after), config, invariant);
	}
	for (const witness of ["NeverCompleted", "NeverUnknown"]) {
		check(
			`ExportWitness${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
