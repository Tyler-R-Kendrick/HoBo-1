import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		setupFiles: [
			fileURLToPath(
				new URL(
					"../../../../test/setup/install-sqlite-provider.ts",
					import.meta.url,
				),
			),
		],
		include: ["test/**/*.test.ts", "contracts/**/*.test.ts"],
		globalSetup: ["test/support/global-setup.ts"],
		testTimeout: 60_000,
		hookTimeout: 120_000,
	},
});
