import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "ManifestPricingSnapshot.tla"), "utf8");
const config = readFileSync(join(root, "ManifestPricingSnapshot.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-manifest-pricing-"));
const check = createModelCheck(scratch, "ManifestPricingSnapshot");
try {
	check("ManifestPricingSnapshot", model, config);
	const lower = "result' = snapshot";
	if (model.split(lower).length !== 2)
		throw new Error("lowering guard changed");
	check(
		"ManifestPricingSnapshotMutation",
		model.replace(lower, "result' = source"),
		config,
		"ValidCatalog",
	);
	const invalid = 'IF source = "invalid"';
	if (model.split(invalid).length !== 2)
		throw new Error("validation guard changed");
	check(
		"ManifestPricingSnapshotValidationMutation",
		model.replace(invalid, "IF FALSE"),
		config,
		"ValidCatalog",
	);
	for (const witness of [
		"UnavailableWitness",
		"ZeroWitness",
		"PricedWitness",
		"RejectedWitness",
		"MutationWitness",
	]) {
		check(
			`ManifestPricingSnapshot${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
