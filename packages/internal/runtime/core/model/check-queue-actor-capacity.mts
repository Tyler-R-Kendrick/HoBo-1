import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "QueueActorCapacity.tla"), "utf8");
const config = readFileSync(join(root, "QueueActorCapacity.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-queue-actor-capacity-model-"));

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "QueueActorCapacity");

try {
	check("QueueActorCapacity", model, config);
	const cases = [
		[
			String.raw`/\ state[c] = "idle" /\ Cardinality({x \in Calls : slot[x]}) < Limit`,
			String.raw`/\ state[c] = "idle"`,
			"Bounded",
		],
		[
			String.raw`/\ slot' = [slot EXCEPT ![c] = pending[c]]`,
			String.raw`/\ slot' = [slot EXCEPT ![c] = FALSE]`,
			"PendingRetainsSlot",
		],
		[
			String.raw`/\ state[c] = "active" /\ ~returned[c] /\ ~pending[c]`,
			String.raw`/\ state[c] \in {"active", "done"} /\ ~pending[c]`,
			"NoLateStart",
		],
	] as const;
	for (const [index, [before, after, invariant]] of cases.entries()) {
		check(
			`QueueActorMutation${index}`,
			mutate(before, after),
			config,
			invariant,
		);
	}
	for (const witness of ["WitnessTimeoutPending", "WitnessCapacityFull"]) {
		check(
			`QueueActor${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
