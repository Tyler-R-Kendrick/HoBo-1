import { fileURLToPath } from "node:url";
import { mergeConfig } from "vitest/config";
import { capVitestWorkers } from "../../../../../scripts/ci/vitest-max-workers.mts";
import root from "../../../../../vitest.config.ts";

export default mergeConfig(root, {
	test: {
		setupFiles: [
			fileURLToPath(new URL("./test/alchemy-home.setup.ts", import.meta.url)),
			fileURLToPath(
				new URL(
					"../../../../../test/setup/install-sqlite-provider.ts",
					import.meta.url,
				),
			),
		],
		maxWorkers: capVitestWorkers(3),
		maxConcurrency: capVitestWorkers(2),
		server: { deps: { inline: [/@alchemy\.run\//, /\/alchemy\//] } },
	},
});
