import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "CatalogPricing.tla"), "utf8");
const config = readFileSync(join(root, "CatalogPricing.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-catalog-pricing-model-"));

const check = createModelCheck(scratch, "CatalogPricing");

try {
	check("CatalogPricing", model, config);
	const mutations = [
		[
			String.raw`Select == /\ phase = "observed" /\ status = seenStatus /\ price = seenPrice /\ unit = seenUnit`,
			String.raw`Select == /\ phase = "observed"`,
			"SelectedFresh",
		],
		[
			String.raw`/\ s = "verified-zero"`,
			String.raw`/\ s \in {"verified-zero", "missing"}`,
			"ZeroVerified",
		],
		[
			String.raw`s \in {"missing", "estimate"}`,
			String.raw`s \in {"missing", "estimate", "unknown"}`,
			"SelectedKnown",
		],
		[
			String.raw`Usable(s, p, u) == /\ u = "known"`,
			String.raw`Usable(s, p, u) == /\ u \in Units`,
			"UnitKnown",
		],
	] as const;
	for (const [index, [before, after, invariant]] of mutations.entries()) {
		if (model.split(before).length !== 2)
			throw new Error("model mutation target changed");
		check(
			`CatalogPricingMutation${index}`,
			model.replace(before, after),
			`SPECIFICATION Spec\nCHECK_DEADLOCK FALSE\nINVARIANT ${invariant}\n`,
			invariant,
		);
	}
	for (const [index, invariant] of [
		"WitnessZero",
		"WitnessPositive",
		"WitnessUnknown",
		"WitnessUnknownVariant",
		"WitnessOversized",
	].entries())
		check(
			`CatalogPricingWitness${index}`,
			model,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
