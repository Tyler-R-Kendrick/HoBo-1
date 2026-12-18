import {
	assertionFailure,
	fullSkillMutants,
	mutatePackage,
	replaceUnique,
} from "../../../../scripts/checks/mutation-harness.mts";

const cases: readonly (readonly [string, string, string])[] = [
	[
		"loaded-guard",
		"this.#components.has(id) || this.#loading.has(id)",
		"false || this.#loading.has(id)"
	],
	[
		"loading-guard",
		"this.#components.has(id) || this.#loading.has(id)",
		"this.#components.has(id) || false"
	],
	[
		"loading-claim",
		"this.#loading.add(id);",
		""
	],
	[
		"identity",
		"if (instance.id !== id)",
		"if (false)"
	],
	[
		"lease-capture",
		"const leases = [...(component.leases ?? [])];",
		"const leases = component.leases ?? [];"
	],
	[
		"claim-release",
		"this.#loading.delete(id);",
		""
	]
];

await fullSkillMutants({
	skill: ".agents/skills/verify-component-load-lifecycle",
	prefix: "hobo-component-load-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, before, after]) => ({
		COMPONENT_LOAD_VERIFY_PACKAGE_ROOT: mutatePackage(temp, "packages/internal/runtime/local", "runtime-local", "src/component-host.ts", (original) =>
			replaceUnique(original, name, before, after),
		),
	}),
	killed: (output) => assertionFailure(output, "FAIL  test/component-load-lifecycle.test.ts >"),
	timeoutMs: 900_000,
});
