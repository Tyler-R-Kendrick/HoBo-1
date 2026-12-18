import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "YardQuoteSearch.tla"), "utf8");
const config = readFileSync(join(root, "YardQuoteSearch.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-yard-search-model-"));

const check = createModelCheck(scratch, "YardQuoteSearch");

try {
	check("YardQuoteSearch", model, config);
	const mutations = [
		[
			String.raw`/\ objective = "min-cost"`,
			String.raw`/\ TRUE`,
			"SupportedObjective",
		],
		[
			String.raw`/\ Minimum(p) /\ Stable(p) /\ chosen' = p`,
			String.raw`/\ Stable(p) /\ chosen' = p`,
			"SelectedCheapest",
		],
		[
			String.raw`/\ Minimum(p) /\ Stable(p) /\ chosen' = p`,
			String.raw`/\ Minimum(p) /\ chosen' = p`,
			"SelectedCheapest",
		],
		[
			String.raw`/\ complete /\ fresh /\ unique /\ bound /\ durable /\ policy`,
			String.raw`/\ fresh /\ unique /\ bound /\ durable /\ policy`,
			"ReservedAuthorized",
		],
		[
			String.raw`/\ complete /\ fresh /\ unique /\ bound /\ durable /\ policy`,
			String.raw`/\ complete /\ unique /\ bound /\ durable /\ policy`,
			"ReservedAuthorized",
		],
		[
			String.raw`/\ complete /\ fresh /\ unique /\ bound /\ durable /\ policy`,
			String.raw`/\ complete /\ fresh /\ bound /\ durable /\ policy`,
			"ReservedAuthorized",
		],
		[
			String.raw`/\ complete /\ fresh /\ unique /\ bound /\ durable /\ policy`,
			String.raw`/\ complete /\ fresh /\ unique /\ durable /\ policy`,
			"ReservedAuthorized",
		],
		[
			String.raw`/\ complete /\ fresh /\ unique /\ bound /\ durable /\ policy`,
			String.raw`/\ complete /\ fresh /\ unique /\ bound /\ policy`,
			"ReservedAuthorized",
		],
		[
			String.raw`/\ complete /\ fresh /\ unique /\ bound /\ durable /\ policy`,
			String.raw`/\ complete /\ fresh /\ unique /\ bound /\ durable`,
			"ReservedAuthorized",
		],
	] as const;
	for (const [index, [before, after, invariant]] of mutations.entries()) {
		if (model.split(before).length !== 2)
			throw new Error("model mutation target changed");
		check(
			`YardQuoteSearchMutation${index}`,
			model.replace(before, after),
			`CONSTANTS Plans = {"a", "b"}\nSPECIFICATION Spec\nCHECK_DEADLOCK FALSE\nINVARIANT ${invariant}\n`,
			invariant,
		);
	}
	for (const [index, invariant] of [
		"WitnessMalformedRejected",
		"WitnessUnsupportedRejected",
		"WitnessReservation",
		"WitnessExpiredRejected",
		"WitnessNoAffordable",
		"WitnessCheaperLessSpecific",
	].entries())
		check(
			`YardQuoteSearchWitness${index}`,
			model,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
