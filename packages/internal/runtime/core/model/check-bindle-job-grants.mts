import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "BindleJobGrants.tla"), "utf8");
const config = readFileSync(join(root, "BindleJobGrants.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-bindle-job-grants-model-"));

const check = createModelCheck(scratch, "BindleJobGrants");

try {
	check("BindleJobGrants", model, config);
	const mutations = [
		[String.raw`/\ declared = captured`, String.raw`/\ TRUE`, "GrantAgreement"],
		[String.raw`/\ DistinctPorts`, String.raw`/\ TRUE`, "NoAliasedPorts"],
		[
			String.raw`/\ request' = r /\ target' = ports[r]`,
			String.raw`/\ request' = r /\ target' \in Ports`,
			"CorrectPort",
		],
	];
	for (const [index, [from, to, invariant]] of mutations.entries()) {
		if (!model.includes(from)) throw new Error(`Missing mutation ${index}`);
		check(
			`BindleJobGrantsMutation${index}`,
			model.replace(from, to),
			config,
			invariant,
		);
	}
	for (const invariant of ["WitnessTwoJobs", "WitnessDispatch"]) {
		check(
			`BindleJobGrants${invariant}`,
			model,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
