import { identifierPattern } from "./language.mts";
import { verifyModules } from "./modules.mts";
import { verifyParser } from "./parser.mts";
import { verifySchemas } from "./schema.mts";

const generated = verifyParser(
	new URL("../dist/_generated/cue/", import.meta.url),
	[
		"CommercialRequest",
		"ComparisonRequest",
		"PlacementComparison",
		"PlacementTerms",
		"Amount",
	],
);
verifySchemas(
	new URL("../dist/_generated/cue/", import.meta.url),
	"calculator.cue",
);
verifyModules(
	new URL("../", import.meta.url),
	generated,
	`
export { parseCommercialRequest, parseComparisonRequest, parsePlacementComparison, } from "./_generated/cue/data_models/parse.js";
export * from "./allocation.js";
export { optimizeCommercialPlan } from "./commercial.js";
export * from "./compare.js";
export { searchConfigurations, } from "./configuration-search.js";
export * from "./decimal.js";
export { journalEntries } from "./journal-log.js";
export { comparePlacementCosts, } from "./placement-costs.js";
export { bandCost, packageCost } from "./rates.js";
export * from "./settlement.js";
`,
);
for (const pattern of [
	"^[a-z0-9][a-z0-9_-]{0,62}$",
	"^[a-f0-9]{64}$",
	"^[a-f0-9]{128}$",
])
	identifierPattern(pattern);
