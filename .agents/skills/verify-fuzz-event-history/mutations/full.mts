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
		"append-without-tick",
		"this.note(tenantId, kind, payload);",
		"this.#appendEvent(tenantId, kind, payload);"
	],
	[
		"accept-owned-kind",
		"REPLAY_OWNED_EVENT_KINDS.has(kind)",
		"false"
	],
	[
		"retain-input-payload",
		"const captured = captureEventPayload(payload);",
		"const captured = payload;"
	],
	[
		"return-live-history",
		"return this.#eventLog.map((event) => ({\n\t\t\t...event,\n\t\t\tpayload: { ...event.payload },\n\t\t}));",
		"return this.#eventLog;"
	],
	[
		"return-live-payload",
		"payload: { ...event.payload },",
		"payload: event.payload,"
	],
	[
		"accept-nonstring-payload",
		"!Object.values(captured).every(\n\t\t\t(value) => value?.constructor === String && Object(value) !== value,\n\t\t)",
		"false"
	],
	[
		"skip-object-check",
		"!payload || Object(payload) !== payload || Array.isArray(payload)",
		"false"
	],
	[
		"late-payload-validation",
		"const captured = captureEventPayload(payload);\n\t\tthis.#advanceClock();",
		"this.#advanceClock();\n\t\tconst captured = captureEventPayload(payload);"
	]
];

function special(name: string, mutated: string): string {
	let changed = mutated;
	if (name === "retain-input-payload") {
		const second = "payload: { ...payload },";
		if (occurrences(changed, second) !== 1)
			throw new Error(`${name}: missing storage copy`);
		changed = replaceOnce(changed, second, "payload,");
	}
	return changed;
}

await fullSkillMutants({
	skill: ".agents/skills/verify-fuzz-event-history",
	prefix: "hobo-fuzz-event-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, before, after]) => ({
		FUZZ_EVENT_VERIFY_PACKAGE_ROOT: mutatePackage(temp, "tools/fuzz", "fuzz", "src/model.ts", (original) =>
			special(name, replaceUnique(original, name, before, after)),
		),
	}),
	killed: (output) => assertionFailure(output, "FAIL  test/property/model-replay.test.ts >"),
	timeoutMs: 900_000,
	workers: workerCount("FUZZ_EVENT_MUTATION_WORKERS", 2),
});
