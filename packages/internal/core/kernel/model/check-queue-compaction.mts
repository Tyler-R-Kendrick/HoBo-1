import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "QueueCompaction.tla"), "utf8");
const config = readFileSync(join(root, "QueueCompaction.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-queue-compaction-model-"));

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "QueueCompaction");

try {
	check("QueueCompaction", model, config);
	const cases = [
		[
			String.raw`/\ phase[c] = "writing" /\ snapshot[c] = revision /\ revision < 4`,
			String.raw`/\ phase[c] = "writing" /\ revision < 4`,
			"OneEffect",
		],
		[
			String.raw`/\ receipts' = receipts \ expired`,
			String.raw`/\ receipts' = {}`,
			"LiveReceipt",
		],
		[
			String.raw`/\ phase[c] = "idle" /\ o \in Operations /\ o \notin expired /\ o \notin receipts`,
			String.raw`/\ phase[c] = "idle" /\ o \in Operations /\ o \notin receipts`,
			"OneEffect",
		],
	] as const;
	for (const [index, [before, after, invariant]] of cases.entries()) {
		check(
			`CompactionMutation${index}`,
			mutate(before, after),
			config,
			invariant,
		);
	}
	for (const witness of [
		"NeverReplay",
		"NeverPruned",
		"NeverFenced",
		"NeverLate",
	]) {
		check(
			`CompactionWitness${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
