import path from "node:path";
import {
	assertionFailure,
	fullSkillMutants,
	head,
	mutatePackage,
	replaceUnique,
	tail,
	workerCount,
} from "../../../../scripts/checks/mutation-harness.mts";

const cases: readonly (readonly [string, string, string])[] = [
	[
		"replay-alias",
		"this.aliasIndex.has(alias) || this.byId.has(alias)",
		"false || this.byId.has(alias)"
	],
	[
		"replay-alias-is-id",
		"this.aliasIndex.has(alias) || this.byId.has(alias)",
		"this.aliasIndex.has(alias) || false"
	],
	[
		"replay-id-is-alias",
		"if (this.aliasIndex.has(id)) {",
		"if (false) {"
	],
	[
		"create-alias-is-id",
		"this.aliasIndex.has(input.alias) || this.byId.has(input.alias)",
		"this.aliasIndex.has(input.alias) || false"
	],
	[
		"reauthorize-revoked",
		"if (existing.status === \"revoked\") {\n\t\t\tthrow Object.assign(new Error(\"cannot authorize a revoked connection\"), {",
		"if (false) {\n\t\t\tthrow Object.assign(new Error(\"cannot authorize a revoked connection\"), {"
	],
	[
		"late-revocation",
		"\t\tif (\n\t\t\texisting.status === \"revoked\" &&\n\t\t\t(event.type === CONNECTION_EVENTS.Authorized ||\n\t\t\t\tevent.type === CONNECTION_EVENTS.HealthChanged ||\n\t\t\t\tevent.type === CONNECTION_EVENTS.NeedsReauth ||\n\t\t\t\tevent.type === CONNECTION_EVENTS.Rotated)\n\t\t)\n\t\t\treturn;",
		""
	]
];

await fullSkillMutants({
	skill: ".agents/skills/verify-connection-lifecycle",
	prefix: "hobo-connection-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, before, after]) => {
		const scratch = mutatePackage(
			temp,
			"packages/internal/identity/core",
			"identity",
			"src/connection.ts",
			(original) => replaceUnique(original, name, before, after),
		);
		return {
			IDENTITY_VERIFY_PACKAGE_ROOT: scratch,
			IDENTITY_VERIFY_SOURCE_ROOT: path.join(scratch, "src"),
		};
	},
	killed: (output) =>
		assertionFailure(output, "FAIL  test/", { parsing: false }),
	report: (name, output) =>
		`${name}: expected a real-code assertion failure:\n${head(output, 8000)}\n...\n${tail(output, 3000)}`,
	timeoutMs: 900_000,
	workers: workerCount("IDENTITY_MUTATION_WORKERS", 2),
});
