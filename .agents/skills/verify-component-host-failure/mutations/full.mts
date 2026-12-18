import {
	assertionFailure,
	fullSkillMutants,
	mutatePackage,
	occurrences,
	replaceOccurrence,
	replaceOnce,
	workerCount,
} from "../../../../scripts/checks/mutation-harness.mts";

const cases: readonly (readonly [string, string, string, number, number])[] =
	[
	[
		"poison",
		"this.#sinkFailed = true;",
		"",
		1,
		0
	],
	[
		"poison-check",
		"if (this.#sinkFailed)",
		"if (false)",
		2,
		1
	],
	[
		"reentrant-check",
		"if (this.#emitting)",
		"if (false)",
		1,
		0
	],
	[
		"reentrant-mark",
		"this.#emitting = true;",
		"",
		1,
		0
	],
	[
		"reentrant-release",
		"this.#emitting = false;",
		"",
		1,
		0
	],
	[
		"async-sink",
		"returned === result && returned.then instanceof Function",
		"false",
		1,
		0
	],
	[
		"provider-entry",
		"this.#requireAvailable();",
		"",
		7,
		0
	],
	[
		"load-entry",
		"this.#requireAvailable();",
		"",
		7,
		1
	],
	[
		"link-entry",
		"this.#requireAvailable();",
		"",
		7,
		2
	],
	[
		"linked-entry",
		"this.#requireAvailable();",
		"",
		7,
		3
	],
	[
		"http-entry",
		"this.#requireAvailable();",
		"",
		7,
		4
	],
	[
		"teardown-entry",
		"this.#requireAvailable();",
		"",
		7,
		5
	],
	[
		"append-entry",
		"this.#requireAvailable();",
		"",
		7,
		6
	],
	[
		"propagate-uncertainty",
		"if (this.#sinkFailed)",
		"if (false)",
		2,
		0
	],
	[
		"busy-guard",
		"if ((this.#inFlight.get(componentId) ?? 0) > 0)",
		"if (false)",
		1,
		0
	],
	[
		"linked-claim",
		"const release = this.#beginInvocation(componentId);",
		"const release = () => {};",
		2,
		0
	],
	[
		"http-claim",
		"const release = this.#beginInvocation(componentId);",
		"const release = () => {};",
		2,
		1
	],
	[
		"linked-release",
		"release();",
		"",
		2,
		0
	],
	[
		"http-release",
		"release();",
		"",
		2,
		1
	]
];

const appendGuard =
	"#append(event: ComponentHostEvent): void {\n\t\tthis.#requireAvailable();";

await fullSkillMutants({
	skill: ".agents/skills/verify-component-host-failure",
	prefix: "hobo-component-failure-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, before, after, count, index]) => ({
		COMPONENT_FAILURE_VERIFY_PACKAGE_ROOT: mutatePackage(
			temp,
			"packages/internal/runtime/local",
			"runtime-local",
			"src/component-host.ts",
			(original) => {
				const found = occurrences(original, before);
				if (found !== count)
					throw new Error(
						`${name}: expected ${count} mutation sites, found ${found}`,
					);
				const changed = replaceOccurrence(original, before, after, index);
				if (name !== "propagate-uncertainty") return changed;
				if (occurrences(changed, appendGuard) !== 1)
					throw new Error("propagate-uncertainty: expected append guard");
				return replaceOnce(
					changed,
					appendGuard,
					"#append(event: ComponentHostEvent): void {",
				);
			},
		),
	}),
	killed: (output) =>
		assertionFailure(output, "FAIL  test/component-host-failure.test.ts >"),
	timeoutMs: 900_000,
	workers: workerCount("COMPONENT_FAILURE_MUTATION_WORKERS", 2),
});
