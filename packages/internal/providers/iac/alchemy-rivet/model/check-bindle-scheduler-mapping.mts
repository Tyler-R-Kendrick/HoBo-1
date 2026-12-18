import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "BindleSchedulerMapping.tla"), "utf8");
const config = readFileSync(join(root, "BindleSchedulerMapping.cfg"), "utf8");
const scratch = mkdtempSync(
	join(tmpdir(), "hobo-bindle-scheduler-mapping-model-"),
);

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "BindleSchedulerMapping");

try {
	check("BindleSchedulerMapping", model, config);
	const cases = [
		[
			String.raw`/\ ~mapped /\ registryMatches /\ graphMatches /\ scopeMatches`,
			String.raw`/\ ~mapped /\ graphMatches /\ scopeMatches`,
			"RegistryAgreement",
		],
		[
			String.raw`/\ ~mapped /\ registryMatches /\ graphMatches /\ scopeMatches`,
			String.raw`/\ ~mapped /\ registryMatches /\ scopeMatches`,
			"GraphAgreement",
		],
		[
			String.raw`/\ ~mapped /\ registryMatches /\ graphMatches /\ scopeMatches`,
			String.raw`/\ ~mapped /\ registryMatches /\ graphMatches`,
			"ScopeAgreement",
		],
		[
			String.raw`/\ mapped' = TRUE /\ physical' = 1`,
			String.raw`/\ mapped' = TRUE /\ physical' = 0`,
			"OnePhysicalResource",
		],
		[
			`bound' = {"application", "schedule"}`,
			`bound' = {"application"}`,
			"CompleteBindings",
		],
	] as const;
	for (const [index, [before, after, invariant]] of cases.entries())
		check(
			`BindleSchedulerMutation${index}`,
			mutate(before, after),
			config,
			invariant,
		);
	check(
		"BindleSchedulerWitness",
		model,
		`${config}\nINVARIANT WitnessMapped\n`,
		"WitnessMapped",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
