import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "ExternalAdmission.tla"), "utf8");
const config = readFileSync(join(root, "ExternalAdmission.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-external-admission-"));
const check = createModelCheck(scratch, "ExternalAdmission");
try {
	check("ExternalAdmission", model, config);
	const guard = String.raw`/\ UNCHANGED <<pricing, budgetAllowed, authorized, admitted, checks>>`;
	if (model.split(guard).length !== 2) throw new Error("preview guard changed");
	check(
		"ExternalAdmissionMutation",
		model.replace(
			guard,
			String.raw`/\ checks' = checks + 1 /\ UNCHANGED <<pricing, budgetAllowed, authorized, admitted>>`,
		),
		config,
		"AdmittedBeforeCheck",
	);
	const authorization = String.raw`IF (pricing = "priced" /\ budgetAllowed) \/ (pricing = "unpriced" /\ authorized)`;
	if (model.split(authorization).length !== 2)
		throw new Error("admission guard changed");
	check(
		"ExternalAdmissionAuthorizationMutation",
		model.replace(authorization, "IF TRUE"),
		config,
		"AuthorizedAdmission",
	);
	for (const [name, replacement] of [
		[
			"Budget",
			String.raw`IF (pricing = "priced" /\ TRUE) \/ (pricing = "unpriced" /\ authorized)`,
		],
		[
			"Unpriced",
			String.raw`IF (pricing = "priced" /\ budgetAllowed) \/ (pricing = "unpriced" /\ TRUE)`,
		],
	] as const) {
		check(
			`ExternalAdmission${name}Mutation`,
			model.replace(authorization, replacement),
			config,
			"AuthorizedAdmission",
		);
	}
	check(
		"ExternalAdmissionWitness",
		model,
		`${config}\nINVARIANT CheckWitness\n`,
		"CheckWitness",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
