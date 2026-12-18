import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "QueueGrantMapping.tla"), "utf8");
const config = readFileSync(join(root, "QueueGrantMapping.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-queue-grant-mapping-model-"));

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "QueueGrantMapping");

try {
	check("QueueGrantMapping", model, config);
	const cases = [
		[
			String.raw`/\ reported = allowed /\ mapped = FALSE`,
			String.raw`/\ reported = Verbs /\ mapped = FALSE`,
			"ReportingAgrees",
		],
		[
			String.raw`/\ ~mapped /\ Unique(declared) /\ AsSet(declared) = allowed`,
			String.raw`/\ ~mapped /\ AsSet(declared) = allowed`,
			"MappingAgrees",
		],
		[
			String.raw`/\ ~mapped /\ Unique(declared) /\ AsSet(declared) = allowed`,
			String.raw`/\ ~mapped /\ Unique(declared)`,
			"MappingAgrees",
		],
		[
			String.raw`/\ mapped /\ dispatched = "none" /\ op \in Ops /\ Verb(op) \in allowed`,
			String.raw`/\ mapped /\ dispatched = "none" /\ op \in Ops`,
			"DispatchAllowed",
		],
		[
			'Verb(op) == IF op = "enqueue" THEN "enqueue" ELSE "dequeue"',
			String.raw`Verb(op) == IF op \in {"enqueue", "complete"} THEN "enqueue" ELSE "dequeue"`,
			"SettlementRequiresDequeue",
		],
	] as const;
	for (const [index, [before, after, invariant]] of cases.entries()) {
		check(
			`QueueGrantMutation${index}`,
			mutate(before, after),
			config,
			invariant,
		);
	}
	for (const witness of ["WitnessEnqueue", "WitnessSettlement"]) {
		check(
			`QueueGrant${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
