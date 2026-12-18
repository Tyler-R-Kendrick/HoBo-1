import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "ExistingExternal.tla"), "utf8");
const config = readFileSync(join(root, "ExistingExternal.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-existing-external-"));
const check = createModelCheck(scratch, "ExistingExternal");
try {
	check("ExistingExternal", model, config);
	const guards = [
		[
			String.raw`IF declared = offered /\ mapVerified`,
			String.raw`IF TRUE /\ mapVerified`,
		],
		[
			String.raw`IF declared = offered /\ mapVerified`,
			String.raw`IF declared = offered /\ TRUE`,
		],
		[
			String.raw`dispatchVerified /\ disclosureVerified /\ checkSucceeded`,
			String.raw`TRUE /\ disclosureVerified /\ checkSucceeded`,
		],
		[
			String.raw`dispatchVerified /\ disclosureVerified /\ checkSucceeded`,
			String.raw`dispatchVerified /\ TRUE /\ checkSucceeded`,
		],
		[
			String.raw`dispatchVerified /\ disclosureVerified /\ checkSucceeded`,
			String.raw`dispatchVerified /\ disclosureVerified /\ TRUE`,
		],
	];
	for (const [index, [guard, replacement]] of guards.entries()) {
		if (model.split(guard).length !== 2) throw new Error("model guard changed");
		check(
			`ExistingExternalGuard${index}`,
			model.replace(guard, replacement),
			config,
			"SafeReachability",
		);
	}
	check(
		"ExistingExternalWitness",
		model,
		`${config}\nINVARIANT ReachableWitness\n`,
		"ReachableWitness",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
