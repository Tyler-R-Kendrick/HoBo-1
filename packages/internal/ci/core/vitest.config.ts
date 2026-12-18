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
		environment: "node",
		globalSetup: ["test/support/postgres-global-setup.ts"],
		include: ["test/**/*.test.ts", "contracts/**/*.test.ts"],
	},
});
