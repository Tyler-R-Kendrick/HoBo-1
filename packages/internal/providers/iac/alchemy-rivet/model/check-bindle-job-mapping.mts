import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "BindleJobMapping.tla"), "utf8");
const config = readFileSync(join(root, "BindleJobMapping.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-bindle-job-mapping-model-"));

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "BindleJobMapping");

try {
	check("BindleJobMapping", model, config);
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
			`bound' = {"application", "job"}`,
			`bound' = {"application"}`,
			"CompleteBindings",
		],
	] as const;
	for (const [index, [before, after, invariant]] of cases.entries())
		check(
			`BindleJobMutation${index}`,
			mutate(before, after),
			config,
			invariant,
		);
	check(
		"BindleJobWitness",
		model,
		`${config}\nINVARIANT WitnessMapped\n`,
		"WitnessMapped",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
