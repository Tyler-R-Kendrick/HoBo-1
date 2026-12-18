import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "BindingOwnership.tla"), "utf8");
const config = readFileSync(join(root, "BindingOwnership.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-binding-ownership-"));
const check = createModelCheck(scratch, "BindingOwnership");
try {
	check("BindingOwnership", model, config);
	const mutations = [
		["IF HasOwner", "IF TRUE", "ExactBindings"],
		["OnlyDeclared /\\ expected", "TRUE /\\ expected", "ExactBindings"],
		[
			"expected = observed /\\ ~resourceWrites",
			"TRUE /\\ ~resourceWrites",
			"ExactBindings",
		],
		[
			"~resourceWrites /\\ typeMatches",
			"TRUE /\\ typeMatches",
			"ExactBindings",
		],
		["/\\ typeMatches\n", "/\\ TRUE\n", "ExactBindings"],
	] as const;
	for (const [index, [before, after, invariant]] of mutations.entries()) {
		if (model.split(before).length !== 2)
			throw new Error("model mutation target changed");
		check(
			`BindingOwnershipMutation${index}`,
			model.replace(before, after),
			config,
			invariant,
		);
	}
	for (const invariant of [
		"UnattachedWitness",
		"WrongOwnerWitness",
		"SharedWitness",
		"WriteWitness",
	])
		check(
			`BindingOwnership${invariant}`,
			model,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
