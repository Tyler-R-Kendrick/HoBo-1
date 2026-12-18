import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { capVitestWorkers } from "../../../../scripts/ci/vitest-max-workers.mts";

export default defineConfig({
	test: {
		isolate: false,
		setupFiles: [
			fileURLToPath(
				new URL(
					"../../../../test/setup/install-sqlite-provider.ts",
					import.meta.url,
				),
			),
		],
		include: ["test/**/*.test.ts"],
		maxWorkers: capVitestWorkers(undefined),
	},
});
