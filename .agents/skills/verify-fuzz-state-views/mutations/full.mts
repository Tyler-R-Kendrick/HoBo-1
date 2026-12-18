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
		"live-bindle-map",
		"return new Map([...this.#bindles].map(([id, row]) => [id, { ...row }]));",
		"return this.#bindles;"
	],
	[
		"live-bindle-row",
		"return new Map([...this.#bindles].map(([id, row]) => [id, { ...row }]));",
		"return new Map([...this.#bindles].map(([id, row]) => [id, row]));"
	],
	[
		"live-capability-map",
		"return new Map(\n\t\t\t[...this.#capabilities].map(([id, row]) => [\n\t\t\t\tid,\n\t\t\t\t{ ...row, verbs: [...row.verbs] },\n\t\t\t]),\n\t\t);",
		"return this.#capabilities;"
	],
	[
		"live-capability-verbs",
		"return new Map(\n\t\t\t[...this.#capabilities].map(([id, row]) => [\n\t\t\t\tid,\n\t\t\t\t{ ...row, verbs: [...row.verbs] },\n\t\t\t]),\n\t\t);",
		"return new Map(\n\t\t\t[...this.#capabilities].map(([id, row]) => [\n\t\t\t\tid,\n\t\t\t\t{ ...row, verbs: row.verbs },\n\t\t\t]),\n\t\t);"
	],
	[
		"live-resource-map",
		"return new Map([...this.#resources].map(([id, row]) => [id, { ...row }]));",
		"return this.#resources;"
	],
	[
		"live-resource-row",
		"return new Map([...this.#resources].map(([id, row]) => [id, { ...row }]));",
		"return new Map([...this.#resources].map(([id, row]) => [id, row]));"
	],
	[
		"live-checkpoints",
		"return new Map(this.#snapshots);",
		"return this.#snapshots;"
	],
	[
		"live-apply-result",
		"return { ...resource };",
		"return resource;"
	],
	[
		"live-retry-result",
		"return { ...existing };",
		"return existing;"
	],
	[
		"live-lookup-result",
		"return resource ? { ...resource } : undefined;",
		"return resource;"
	],
	[
		"public-tenant-restore",
		"#restoreTenant(tenantId: string, blob: SnapshotBlob): void {",
		"restoreTenant(tenantId: string, blob: SnapshotBlob): void {"
	],
	[
		"interrupts-detached-result",
		"const resource = this.#findByKey(tenantId, idempotencyKey);\n\t\tif (!resource) return;",
		"const resource = this.findByKey(tenantId, idempotencyKey);\n\t\tif (!resource) return;"
	]
];

function special(name: string, mutated: string): string {
	let changed = mutated;
	if (name === "public-tenant-restore") {
		const site = "this.#restoreTenant(tenantId, blob);";
		if (occurrences(changed, site) !== 1)
			throw new Error(`${name}: missing call site`);
		changed = replaceOnce(changed, site, "this.restoreTenant(tenantId, blob);");
	}
	return changed;
}

await fullSkillMutants({
	skill: ".agents/skills/verify-fuzz-state-views",
	prefix: "hobo-fuzz-views-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, before, after]) => ({
		FUZZ_VIEWS_VERIFY_PACKAGE_ROOT: mutatePackage(temp, "tools/fuzz", "fuzz", "src/model.ts", (original) =>
			special(name, replaceUnique(original, name, before, after)),
		),
	}),
	killed: (output) => assertionFailure(output, "FAIL  test/property/"),
	timeoutMs: 900_000,
	workers: workerCount("FUZZ_VIEWS_MUTATION_WORKERS", 2),
});
