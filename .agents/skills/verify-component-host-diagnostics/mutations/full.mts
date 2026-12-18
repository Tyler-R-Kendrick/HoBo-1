import {
	assertionFailure,
	fullSkillMutants,
	mutatePackage,
	replaceUnique,
	workerCount,
} from "../../../../scripts/checks/mutation-harness.mts";

const cases: readonly (readonly [string, string, string])[] = [
	[
		"lifecycle-record",
		"? { ...lifecycle }",
		"? lifecycle"
	],
	[
		"sink-record",
		"const mirrorEvent = { ...event };",
		"const mirrorEvent = event;"
	],
	[
		"returned-array",
		"return this.#eventMirror.map((event) => ({ ...event }));",
		"return this.#eventMirror;"
	],
	[
		"returned-record",
		"return this.#eventMirror.map((event) => ({ ...event }));",
		"return [...this.#eventMirror];"
	]
];

await fullSkillMutants({
	skill: ".agents/skills/verify-component-host-diagnostics",
	prefix: "hobo-component-diagnostics-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, before, after]) => ({
		COMPONENT_DIAGNOSTICS_VERIFY_PACKAGE_ROOT: mutatePackage(temp, "packages/internal/runtime/local", "runtime-local", "src/component-host.ts", (original) =>
			replaceUnique(original, name, before, after),
		),
	}),
	killed: (output) => assertionFailure(output, "FAIL  test/component-host-diagnostics.test.ts >"),
	timeoutMs: 900_000,
	workers: workerCount("COMPONENT_DIAGNOSTICS_MUTATION_WORKERS", 2),
});
