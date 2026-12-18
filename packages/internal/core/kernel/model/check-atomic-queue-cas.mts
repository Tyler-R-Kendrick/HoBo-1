import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "AtomicQueueCas.tla"), "utf8");
const config = readFileSync(join(root, "AtomicQueueCas.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-atomic-queue-cas-model-"));

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "AtomicQueueCas");

try {
	check("AtomicQueueCas", model, config);
	const cases = [
		[
			String.raw`/\ phase[c] = "writing" /\ snapshot[c] = revision`,
			String.raw`/\ phase[c] = "writing"`,
			"OneEffect",
		],
		[
			'IF binding = payload[c] THEN "committed" ELSE "conflict"',
			'IF binding = payload[c] THEN "committed" ELSE "committed"',
			"BoundResult",
		],
		[
			'IF binding = payload[c] THEN "committed" ELSE "conflict"',
			'IF binding = payload[c] THEN "conflict" ELSE "conflict"',
			"ConflictIsDifferent",
		],
		[
			String.raw`/\ response' = [response EXCEPT ![c] = "unknown"]
  /\ UNCHANGED <<payload, phase, snapshot, slot, attempts, revision,`,
			String.raw`/\ response' = [response EXCEPT ![c] = "unknown"] /\ slot' = [slot EXCEPT ![c] = FALSE]
  /\ UNCHANGED <<payload, phase, snapshot, attempts, revision,`,
			"PendingRetainsSlot",
		],
	] as const;
	for (const [index, [before, after, invariant]] of cases.entries()) {
		check(`CasMutation${index}`, mutate(before, after), config, invariant);
	}
	for (const witness of [
		"NeverLate",
		"NeverRecovered",
		"NeverConflict",
		"NeverExpiredAfterEffect",
	]) {
		check(
			`CasWitness${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
