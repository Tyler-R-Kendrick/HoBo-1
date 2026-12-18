import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "SchedulerReservation.tla"), "utf8");
const config = readFileSync(join(root, "SchedulerReservation.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-rivet-scheduler-model-"));

const check = createModelCheck(scratch, "SchedulerReservation");

try {
	check("SchedulerReservation", model, config);
	const mutations = [
		[
			String.raw`/\ attempts < 2
              /\ attempts = 0`,
			String.raw`/\ attempts < 2
              /\ TRUE`,
			"AtMostOneAttempt",
		],
		[String.raw`/\ origin = "ours"`, String.raw`/\ TRUE`, "NoFalseSuccess"],
		[
			"ELSE IF reservation = spec[r]",
			"ELSE IF reservation # spec[r]",
			"NoFalseConflict",
		],
	];
	for (const [index, [from, to, invariant]] of mutations.entries()) {
		if (!model.includes(from)) throw new Error(`Missing mutation ${index}`);
		check(
			`SchedulerReservationMutation${index}`,
			model.replace(from, to),
			config,
			invariant,
		);
	}
	for (const invariant of [
		"WitnessLostCommit",
		"WitnessConflict",
		"WitnessCrossKindConflict",
		"WitnessReplay",
		"WitnessForeign",
	]) {
		check(
			`SchedulerReservation${invariant}`,
			model,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
