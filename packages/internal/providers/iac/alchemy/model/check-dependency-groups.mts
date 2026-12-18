import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "DependencyGroups.tla"), "utf8");
const config = readFileSync(join(root, "DependencyGroups.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-dependency-groups-model-"));

const check = createModelCheck(scratch, "DependencyGroups");

try {
	check("DependencyGroups", model, config);
	for (const witness of ["WitnessOwner", "WitnessAlias", "WitnessOther"])
		check(
			`DependencyGroups${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
	const target = String.raw`/\ state = "idle" /\ declared`;
	if (model.split(target).length !== 2)
		throw new Error("model mutation target changed");
	check(
		"DependencyGroupsMutation",
		model.replace(target, String.raw`/\ state = "idle"`),
		config,
		"DeclaredOnly",
	);
	const alias = `[] target = "alias" -> {"primary"}`;
	if (model.split(alias).length !== 2)
		throw new Error("alias mutation target changed");
	check(
		"DependencyGroupsAliasMutation",
		model.replace(alias, `[] target = "alias" -> {"primary", "companion"}`),
		config,
		"AliasOnlyPrimary",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
