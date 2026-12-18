import path from "node:path";
import { fileURLToPath } from "node:url";
import { describeConcern } from "@hobo/testing-contract-harness";

import * as pluginManifest from "../src/plugin-manifest.js";

describeConcern("plugin manifest", {
	subject: () => pluginManifest,
	cases: path.join(
		path.dirname(fileURLToPath(import.meta.url)),
		"plugin-manifest.cases.jsonl",
	),
	uncovered: {
		PluginManifestParseError:
			"an error type, asserted by the throwsSubset cases rather than called",
	},
});
