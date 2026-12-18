import {
	assertionFailure,
	fullSkillMutants,
	mutatePackage,
	replaceUnique,
	occurrences,
	replaceOnce,
	replaceEvery,
	workerCount,
} from "../../../../scripts/checks/mutation-harness.mts";

const cases: readonly (readonly [string, string, string])[] = [
	[
		"missing-baseline",
		"if (pristine) this.#replayBaseline = raw;",
		"if (pristine) {}"
	],
	[
		"ignore-baseline",
		"if (this.#replayBaseline !== undefined) copy.restore(this.#replayBaseline);",
		""
	],
	[
		"missing-restore-event",
		"else this.#appendEvent(\"system\", \"model.restored\", { snapshot: raw });",
		"else {}"
	],
	[
		"ignore-restore-event",
		"copy.restore(event.payload.snapshot ?? \"\");",
		"copy.note(event.tenantId, \"ignored.restore\", { ...event.payload });"
	],
	[
		"reuse-replacement-clock",
		"this.#clock = pristine ? blob.clock : baseClock + 1;",
		"this.#clock = pristine ? blob.clock : baseClock;"
	],
	[
		"skip-fingerprint",
		"candidate.fingerprint() !== blob.fingerprint",
		"false"
	],
	[
		"accept-duplicate-ids",
		"row.id !== id || seen.has(id)",
		"row.id !== id"
	],
	[
		"accept-mismatched-id",
		"row.id !== id || seen.has(id)",
		"seen.has(id)"
	],
	[
		"accept-unknown-verb",
		"!row.verbs.every(isVerb)",
		"false"
	],
	[
		"accept-unknown-status",
		"!isResourceStatus(row.status)",
		"false"
	],
	[
		"ignore-clock-limit",
		"baseClock >= Number.MAX_SAFE_INTEGER",
		"false"
	],
	[
		"partial-before-parse",
		"const blob = parseSnapshot(raw);",
		"this.#clock = 0;\n\t\tconst blob = parseSnapshot(raw);"
	],
	[
		"mutable-rollback-target",
		"#lastRollbackTarget: number | null = null;",
		"lastRollbackTarget: number | null = null;"
	],
	[
		"public-replay-baseline",
		"#replayBaseline: string | undefined;",
		"replayBaseline: string | undefined;"
	]
];

function special(name: string, mutated: string): string {
	let changed = mutated;
	if (name === "mutable-rollback-target") {
		const getter =
			"\tget lastRollbackTarget(): number | null {\n\t\treturn this.#lastRollbackTarget;\n\t}\n\n";
		if (occurrences(changed, getter) !== 1)
			throw new Error(`${name}: missing getter`);
		changed = replaceEvery(
			replaceOnce(changed, getter, ""),
			"this.#lastRollbackTarget",
			"this.lastRollbackTarget",
		);
	}
	if (name === "public-replay-baseline")
		changed = replaceEvery(changed, "this.#replayBaseline", "this.replayBaseline");
	return changed;
}

await fullSkillMutants({
	skill: ".agents/skills/verify-fuzz-restore",
	prefix: "hobo-fuzz-restore-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, before, after]) => ({
		FUZZ_RESTORE_VERIFY_PACKAGE_ROOT: mutatePackage(temp, "tools/fuzz", "fuzz", "src/model.ts", (original) =>
			special(name, replaceUnique(original, name, before, after)),
		),
	}),
	killed: (output) => assertionFailure(output, "FAIL  test/property/model-replay.test.ts >"),
	timeoutMs: 900_000,
	workers: workerCount("FUZZ_RESTORE_MUTATION_WORKERS", 2),
});
