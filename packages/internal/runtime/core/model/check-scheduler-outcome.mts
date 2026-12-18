import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "SchedulerOutcome.tla"), "utf8");
const config = readFileSync(join(root, "SchedulerOutcome.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-scheduler-outcome-model-"));

const check = createModelCheck(scratch, "SchedulerOutcome");

try {
	check("SchedulerOutcome", model, config);
	const mutations = [
		[
			String.raw`/\ phase' = "closed" /\ disclosure' = "denied"`,
			String.raw`/\ phase' = "closed" /\ disclosure' = "unknown"`,
			"PreDispatchDenial",
		],
		[
			String.raw`/\ phase' = "uncertain"
           /\ disclosure' = "unknown"`,
			String.raw`/\ phase' = "uncertain"
           /\ disclosure' = "denied"`,
			"TimeoutIsUnknown",
		],
		[
			String.raw`/\ effect = "committed" /\ authorized`,
			String.raw`/\ authorized`,
			"NoFalseSuccess",
		],
		[
			String.raw`phase = "dispatched" /\ effect = "none" /\ authorized`,
			String.raw`phase = "dispatched" /\ authorized`,
			"NoFalseDenial",
		],
		[
			String.raw`/\ effect = "committed" /\ authorized`,
			String.raw`/\ effect = "committed"`,
			"NoUnauthorizedSuccess",
		],
		[
			String.raw`phase = "checked" /\ authorized /\ phase' = "dispatched"`,
			String.raw`(phase = "checked" \/ clockFailedBeforeDispatch) /\ authorized /\ phase' = "dispatched"`,
			"NoEffectAfterClockFailure",
		],
		[
			String.raw`/\ disclosure' = "unknown" /\ clockFailedAfterDispatch' = TRUE`,
			String.raw`/\ disclosure' = "denied" /\ clockFailedAfterDispatch' = TRUE`,
			"ClockFailureAfterIsUnknown",
		],
	];
	for (const [index, [from, to, invariant]] of mutations.entries()) {
		if (!model.includes(from)) throw new Error(`Missing mutation ${index}`);
		check(
			`SchedulerMutation${index}`,
			model.replace(from, to),
			invariant === "ClockFailureAfterIsUnknown"
				? config.replace("TimeoutIsUnknown ", "")
				: config,
			invariant,
		);
	}
	for (const invariant of [
		"WitnessWithdrawnBeforeDispatch",
		"WitnessCommittedUnknown",
		"WitnessDenied",
		"WitnessSuccess",
		"WitnessClockFailure",
		"WitnessClockFailureAfter",
		"WitnessClockThrowBefore",
		"WitnessClockNonfiniteBefore",
		"WitnessClockBackwardsBefore",
		"WitnessClockThrowAfter",
		"WitnessClockNonfiniteAfter",
		"WitnessClockBackwardsAfter",
	]) {
		check(
			`Scheduler${invariant}`,
			model,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
