import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertModelCheckExited,
	runBoundedModelCheck,
} from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "AwsCalendarSchedule.tla"), "utf8");
const config = readFileSync(join(root, "AwsCalendarSchedule.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-aws-calendar-model-"));
function mutate(before: string, after: string) {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}
function check(name: string, source: string, cfg: string, invariant?: string) {
	const base = join(scratch, name);
	writeFileSync(`${base}.tla`, source.replaceAll("AwsCalendarSchedule", name));
	writeFileSync(`${base}.cfg`, cfg);
	const result = runBoundedModelCheck(
		[
			"-workers",
			"1",
			"-metadir",
			`${base}-states`,
			"-config",
			`${base}.cfg`,
			`${base}.tla`,
		],
		scratch,
	);
	assertModelCheckExited(result);
	const output = `${result.stdout}\n${result.stderr}`;
	if (invariant) {
		if (
			result.status === 0 ||
			!output.includes(`Invariant ${invariant} is violated`)
		)
			throw new Error(`${name} did not violate ${invariant}:\n${output}`);
		process.stdout.write(`${name}: ${invariant} counterexample found\n`);
	} else {
		if (result.status !== 0 || !output.includes("No error has been found"))
			throw new Error(`${name} failed:\n${output}`);
		process.stdout.write(
			`${name}: ${output.match(/\d+ states generated, \d+ distinct states found/u)?.[0] ?? "checked"}\n`,
		);
	}
}
try {
	check("AwsCalendarSchedule", model, config);
	check(
		"WrongSunday",
		mutate('Emit(d) == <<"SUN",', 'Emit(d) == <<"MON",'),
		config,
		"CorrectWeekdays",
	);
	check(
		"InvalidFebruary",
		mutate("IF m = 2 THEN 29", "IF m = 2 THEN 31"),
		config,
		"NoImpossibleDate",
	);
	check(
		"UnboundedDayStep",
		mutate(
			'input.kind = "day-step" -> input.day \\in 1..31',
			'input.kind = "day-step" -> input.day \\in 0..32',
		),
		config,
		"BoundedSteps",
	);
	check(
		"DeniedSunday",
		mutate(
			'input.kind = "weekday" -> input.day \\in 0..6',
			'input.kind = "weekday" -> input.day \\in 1..6',
		),
		config,
		"NoFalseDenial",
	);
	check(
		"AmbiguousDays",
		mutate("[] OTHER -> FALSE", "[] OTHER -> TRUE"),
		config,
		"NoAmbiguousDays",
	);
	for (const witness of ["WitnessAccepted", "WitnessDenied"]) {
		check(witness, model, `${config}\nINVARIANT ${witness}\n`, witness);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
