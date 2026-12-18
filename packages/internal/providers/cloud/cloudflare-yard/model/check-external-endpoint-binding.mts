import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "ExternalEndpointBinding.tla"), "utf8");
const config = readFileSync(join(root, "ExternalEndpointBinding.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-external-binding-model-"));
const check = createModelCheck(scratch, "ExternalEndpointBinding");
try {
	check("ExternalEndpointBinding", model, config);
	const mutations = [
		{
			from: String.raw`/\ decision \in {"priced", "unpriced"} /\ ~admitted`,
			to: String.raw`/\ TRUE /\ ~admitted`,
			invariant: "AdmissionSound",
		},
		{
			from: String.raw`/\ admitted /\ available /\ identityCurrent /\ ~checked`,
			to: String.raw`/\ admitted /\ TRUE /\ identityCurrent /\ ~checked`,
			invariant: "CheckWasAuthorized",
		},
		{
			from: String.raw`/\ admitted /\ checked /\ checkedIdentity /\ ~bound`,
			to: String.raw`/\ admitted /\ TRUE /\ TRUE /\ ~bound`,
			invariant: "BoundRequiresAdmission",
		},
	];
	for (const [index, mutation] of mutations.entries()) {
		if (model.split(mutation.from).length !== 2)
			throw new Error("model mutation target changed");
		check(
			`ExternalEndpointMutation${index}`,
			model.replace(mutation.from, mutation.to),
			config,
			mutation.invariant,
		);
	}
	for (const witness of [
		"DeniedWitness",
		"SuccessWitness",
		"UnpricedWitness",
		"PartialDeniedWitness",
		"UnavailableWitness",
		"RevokedAfterCheckWitness",
	])
		check(
			`ExternalEndpoint${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
