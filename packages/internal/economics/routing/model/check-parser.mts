import { verifyModules } from "../../calculator/model/modules.mts";
import { verifyParser } from "../../calculator/model/parser.mts";
import { verifySchemas } from "../../calculator/model/schema.mts";

let verified = false;
export function verifyNetworkParser() {
	if (verified) return;
	const generated = verifyParser(
		new URL("../dist/_generated/cue/", import.meta.url),
		["Network"],
	);
	verifySchemas(
		new URL("../dist/_generated/cue/", import.meta.url),
		"routing.cue",
	);
	verifyModules(
		new URL("../", import.meta.url),
		generated,
		`
export { parseNetwork } from "./_generated/cue/data_models/parse.js";
export { pathsBetween, quoteNetwork } from "./network.js";
export { simulate, summarize } from "./simulation.js";
export { route } from "./solver.js";
`,
		{
			"@hobo/economics-calculator": new URL(
				"../../calculator/",
				import.meta.url,
			),
		},
	);

	verified = true;
}
