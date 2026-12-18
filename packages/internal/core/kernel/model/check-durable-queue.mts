import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "DurableQueue.tla"), "utf8");
const config = readFileSync(join(root, "DurableQueue.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-durable-queue-model-"));

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "DurableQueue");

try {
	check("DurableQueue", model, config);
	const cases = [
		[
			String.raw`/\ phase = "idle" /\ dispatches = 0 /\ clock = "open" /\ p \in Payloads`,
			String.raw`/\ phase \in {"idle", "pending"} /\ dispatches < 2 /\ clock = "open" /\ p \in Payloads`,
			"OneDispatch",
		],
		[
			String.raw`/\ response' = "unknown" /\ request' = pinned
  /\ UNCHANGED <<phase, clock, pinned, value, slot, dispatches, generation,`,
			String.raw`/\ response' = "unknown" /\ request' = pinned /\ slot' = FALSE
  /\ UNCHANGED <<phase, clock, pinned, value, dispatches, generation,`,
			"PendingRetainsCapacity",
		],
		[
			String.raw`/\ phase' = "done" /\ value' = pinned /\ slot' = FALSE`,
			String.raw`/\ phase' = "done" /\ value' = (IF pinned = "a" THEN "b" ELSE "a") /\ slot' = FALSE`,
			"CommittedMatchesRequest",
		],
		[
			String.raw`/\ response' = "conflict" /\ request' = p`,
			String.raw`/\ response' = "conflict" /\ request' = pinned`,
			"ConflictDidNotCommit",
		],
		[
			String.raw`/\ ~completed /\ g = lease /\ g \in 1..2`,
			String.raw`/\ ~completed /\ g < lease /\ g \in 1..2`,
			"CurrentLeaseOnly",
		],
	] as const;
	for (const [index, [before, after, invariant]] of cases.entries()) {
		check(`QueueMutation${index}`, mutate(before, after), config, invariant);
	}
	for (const witness of [
		"NeverUnknownAfterCommit",
		"NeverExpiredAfterCommit",
		"NeverReplay",
		"NeverReplacement",
		"NeverStaleRejection",
	]) {
		check(
			`QueueWitness${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
