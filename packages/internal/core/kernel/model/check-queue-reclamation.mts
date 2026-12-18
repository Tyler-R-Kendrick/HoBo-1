import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "QueueReclamation.tla"), "utf8");
const config = readFileSync(join(root, "QueueReclamation.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-queue-reclamation-model-"));

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "QueueReclamation");

try {
	check("QueueReclamation", model, config);
	const cases = [
		[
			String.raw`/\ phase = "pending" /\ reclaimRevision = revision /\ revision < 6`,
			String.raw`/\ phase = "pending" /\ revision < 6`,
			"LiveReferences",
		],
		[
			String.raw`/\ reclaimSet' = completed \ live`,
			String.raw`/\ reclaimSet' = completed`,
			"LiveReferences",
		],
		[
			String.raw`/\ UNCHANGED <<live, nextId, reclaimRevision, reclaimSet, replayed, fenced>>`,
			String.raw`/\ nextId' = 1 /\ UNCHANGED <<live, reclaimRevision, reclaimSet, replayed, fenced>>`,
			"UniqueSequence",
		],
	] as const;
	for (const [index, [before, after, invariant]] of cases.entries()) {
		check(
			`ReclamationMutation${index}`,
			mutate(before, after),
			config,
			invariant,
		);
	}
	for (const witness of ["NeverReclaimed", "NeverReplayed", "NeverFenced"]) {
		check(
			`ReclamationWitness${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
