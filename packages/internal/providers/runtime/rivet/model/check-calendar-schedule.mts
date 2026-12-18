import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "CalendarSchedule.tla"), "utf8");
const config = readFileSync(join(root, "CalendarSchedule.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-rivet-calendar-model-"));

const check = createModelCheck(scratch, "CalendarSchedule");

try {
	check("CalendarSchedule", model, config);
	const mutations = [
		[
			'input.kind = "date" -> input.month \\in 1..12',
			'input.kind = "date" -> input.month \\in 0..13',
			"NoInvalidMonth",
		],
		[
			'input.kind = "date" -> input.month \\in 1..12',
			'input.kind = "date" -> input.month \\in 1..11',
			"NoFalseDenial",
		],
		["input.day <= MaxDay(input.month)", "input.day <= 31", "NoImpossibleDate"],
		[
			"input.day <= MaxDay(input.month)",
			"input.day < MaxDay(input.month)",
			"NoFalseDenial",
		],
		[
			'input.kind = "day-step" -> input.step \\in 1..31',
			'input.kind = "day-step" -> input.step \\in 0..32',
			"BoundedSteps",
		],
		[
			'input.kind = "week-step" -> input.step \\in 1..7',
			'input.kind = "week-step" -> input.step \\in 0..8',
			"BoundedSteps",
		],
		[
			'input.kind = "week-day" -> input.day \\in 0..6',
			'input.kind = "week-day" -> input.day \\in 0..7',
			"BoundedWeekday",
		],
		[
			'input.kind = "week-day" -> input.day \\in 0..6',
			'input.kind = "week-day" -> input.day \\in 1..6',
			"NoFalseDenial",
		],
		[
			'input.kind = "week-name" -> input.day \\in 0..6',
			'input.kind = "week-name" -> input.day \\in 0..7',
			"BoundedWeekday",
		],
		[
			'input.kind = "week-name" -> input.day \\in 0..6',
			'input.kind = "week-name" -> input.day \\in 1..6',
			"NoFalseDenial",
		],
		["input.day <= input.step", "input.day <= 7", "BoundedRange"],
		["input.day <= input.step", "input.day < input.step", "NoFalseDenial"],
		[
			'input.kind = "range-mixed" -> FALSE',
			'input.kind = "range-mixed" -> TRUE',
			"NoMixedRange",
		],
		[
			'input.kind = "day-step" -> input.step \\in 1..31',
			'input.kind = "day-step" -> input.step \\in 1..30',
			"NoFalseDenial",
		],
		[
			'input.kind = "week-step" -> input.step \\in 1..7',
			'input.kind = "week-step" -> input.step \\in 1..6',
			"NoFalseDenial",
		],
		[
			'input.kind = "both" -> FALSE',
			'input.kind = "both" -> TRUE',
			"NoAmbiguousDays",
		],
		[
			'input.kind = "wildcard" -> TRUE',
			'input.kind = "wildcard" -> FALSE',
			"WildcardAccepted",
		],
	];
	for (const [index, [from, to, invariant]] of mutations.entries()) {
		if (!model.includes(from)) throw new Error(`Missing mutation ${index}`);
		check(
			`CalendarScheduleMutation${index}`,
			model.replace(from, to),
			config,
			invariant,
		);
	}
	for (const invariant of [
		"WitnessAccepted",
		"WitnessDenied",
		"WitnessRangeAccepted",
		"WitnessRangeDenied",
		"WitnessMixedDenied",
	]) {
		check(
			`CalendarSchedule${invariant}`,
			model,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
