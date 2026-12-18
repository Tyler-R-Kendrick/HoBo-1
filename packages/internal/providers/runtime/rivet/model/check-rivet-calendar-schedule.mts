import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertModelCheckExited,
	runBoundedModelCheck,
} from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "RivetCalendarSchedule.tla"), "utf8");
const config = readFileSync(join(root, "RivetCalendarSchedule.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-rivet-calendar-model-"));
function mutate(before: string, after: string) {
	const boundary = model.indexOf("Legal ==");
	if (boundary < 0) throw new Error("calendar oracle missing");
	const implementation = model.slice(0, boundary);
	if (implementation.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return implementation.replace(before, after) + model.slice(boundary);
}
function check(name: string, source: string, cfg: string, invariant?: string) {
	const base = join(scratch, name);
	writeFileSync(
		`${base}.tla`,
		source.replaceAll("RivetCalendarSchedule", name),
	);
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
	check("RivetCalendarSchedule", model, config);
	check(
		"InvalidFebruary",
		mutate("IF m = 2 THEN 29", "IF m = 2 THEN 31"),
		config,
		"NoInvalidAdmission",
	);
	check(
		"InvalidDay",
		mutate("input.day \\in 1..31", "input.day \\in 0..31"),
		config,
		"NoInvalidAdmission",
	);
	check(
		"InvalidWeekday",
		mutate(
			'input.kind = "weekday" -> input.day \\in 0..6',
			'input.kind = "weekday" -> input.day \\in 0..7',
		),
		config,
		"NoInvalidAdmission",
	);
	check(
		"AmbiguousDays",
		mutate("[] OTHER -> FALSE", "[] OTHER -> TRUE"),
		config,
		"NoInvalidAdmission",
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
	for (const witness of ["WitnessAccepted", "WitnessDenied"]) {
		check(witness, model, `${config}\nINVARIANT ${witness}\n`, witness);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
