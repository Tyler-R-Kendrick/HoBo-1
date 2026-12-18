import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "AtomicTopicBus.tla"), "utf8");
const config = readFileSync(join(root, "AtomicTopicBus.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-atomic-topic-bus-model-"));

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "AtomicTopicBus");

try {
	check("AtomicTopicBus", model, config);
	check(
		"AtomicTopicBusRoutingMutation",
		mutate(
			String.raw`IF request \in Declared THEN request ELSE "orders"`,
			'"orders"',
		),
		config,
		"DeclaredTopicRouted",
	);
	check(
		"AtomicTopicBusGuardMutation",
		mutate(String.raw`request = selected /\ request \in Declared`, "TRUE"),
		config,
		"NoCrossTopicEffect",
	);
	check(
		"AtomicTopicBusEffectWitness",
		model,
		`${config}\nINVARIANT NoDeclaredEffect\n`,
		"NoDeclaredEffect",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
