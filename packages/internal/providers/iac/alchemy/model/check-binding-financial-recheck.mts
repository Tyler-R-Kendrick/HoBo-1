import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "BindingFinancialRecheck.tla"), "utf8");
const config = readFileSync(join(root, "BindingFinancialRecheck.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-binding-recheck-"));
const check = createModelCheck(scratch, "BindingFinancialRecheck");
try {
	check("BindingFinancialRecheck", model, config);
	const mutations = [
		["IF coverageValid", "IF TRUE", "SafeStart"],
		[
			"THEN priceComplete ELSE unpricedAllowed",
			"THEN TRUE ELSE unpricedAllowed",
			"SafeStart",
		],
		[
			"THEN priceComplete ELSE unpricedAllowed",
			"THEN priceComplete ELSE TRUE",
			"SafeStart",
		],
		["phase' = IF authorityLive THEN", "phase' = IF TRUE THEN", "SafeStart"],
		["IF stateStable THEN", "IF TRUE THEN", "SafeStart"],
		["IF planMatches", "IF TRUE", "SafeStart"],
		["subjectMatches THEN", "TRUE THEN", "SafeStart"],
		['ELSE {"held"}', 'ELSE {"complete"}', "CompletedWithAuthority"],
	] as const;
	for (const [index, [before, after, invariant]] of mutations.entries()) {
		if (model.split(before).length !== 2)
			throw new Error("model mutation target changed");
		check(
			`BindingFinancialRecheckMutation${index}`,
			model.replace(before, after),
			config,
			invariant,
		);
	}
	for (const invariant of [
		"MissingPriceWitness",
		"UnpricedWitness",
		"ChangedPlanWitness",
		"ChangedSubjectWitness",
		"UncertainWitness",
		"RevokedWitness",
	])
		check(
			`BindingFinancialRecheck${invariant}`,
			model,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
