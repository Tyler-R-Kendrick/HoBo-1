import {
	assertionFailure,
	fullSkillMutants,
	mutatePackage,
	replaceUnique,
	occurrences,
	replaceOnce,
	workerCount,
} from "../../../../scripts/checks/mutation-harness.mts";

const cases: readonly (readonly [string, string, string])[] = [
	[
		"missing-tick-event",
		"this.#appendEvent(\"system\", \"clock.advanced\", {});",
		""
	],
	[
		"missing-set-event",
		"this.#appendEvent(\"system\", \"clock.set\", { value: String(value) });",
		""
	],
	[
		"ignore-tick-event",
		"copy.tick();",
		""
	],
	[
		"ignore-set-event",
		"copy.clock = Number(event.payload.value);",
		""
	],
	[
		"invalid-assignment",
		"!Number.isSafeInteger(value) ||",
		"false ||"
	],
	[
		"backward-assignment",
		"value < 0 || value < this.#clock",
		"false"
	],
	[
		"tick-event-too-early",
		"const next = this.#advanceClock();\n\t\tthis.#appendEvent(\"system\", \"clock.advanced\", {});",
		"this.#appendEvent(\"system\", \"clock.advanced\", {});\n\t\tconst next = this.#advanceClock();"
	],
	[
		"set-event-too-early",
		"set clock(value: number) {\n\t\tif (!Number.isSafeInteger(value) || value < 0 || value < this.#clock) {",
		"set clock(value: number) {\n\t\tthis.#appendEvent(\"system\", \"clock.set\", { value: String(value) });\n\t\tif (!Number.isSafeInteger(value) || value < 0 || value < this.#clock) {"
	],
	[
		"allow-clock-tick-note",
		"\t\"clock.advanced\",\n",
		""
	],
	[
		"allow-clock-set-note",
		"\t\"clock.set\",\n",
		""
	],
	[
		"wrong-set-event-value",
		"{ value: String(value) }",
		"{ value: \"0\" }"
	]
];

function special(name: string, mutated: string): string {
	let changed = mutated;
	if (name === "set-event-too-early") {
		const site =
			'this.#clock = value;\n\t\tthis.#appendEvent("system", "clock.set", { value: String(value) });';
		if (occurrences(changed, site) !== 1)
			throw new Error(`${name}: missing original append site`);
		changed = replaceOnce(changed, site, "this.#clock = value;");
	}
	return changed;
}

await fullSkillMutants({
	skill: ".agents/skills/verify-fuzz-clock-replay",
	prefix: "hobo-fuzz-clock-replay-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, before, after]) => ({
		FUZZ_CLOCK_REPLAY_VERIFY_PACKAGE_ROOT: mutatePackage(temp, "tools/fuzz", "fuzz", "src/model.ts", (original) =>
			special(name, replaceUnique(original, name, before, after)),
		),
	}),
	killed: (output) => assertionFailure(output, "FAIL  test/property/"),
	timeoutMs: 900_000,
	workers: workerCount("FUZZ_CLOCK_REPLAY_MUTATION_WORKERS", 2),
});
