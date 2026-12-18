import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

import { capVitestWorkers } from "../../../../../scripts/ci/vitest-max-workers.mts";

export default defineConfig({
	test: {
		maxWorkers: capVitestWorkers(undefined),
		maxConcurrency: capVitestWorkers(3),
		setupFiles: [
			fileURLToPath(
				new URL(
					"../../../../../test/setup/install-sqlite-provider.ts",
					import.meta.url,
				),
			),
		],
		environment: "node",
		include: ["test/**/*.test.ts"],
	},
});
