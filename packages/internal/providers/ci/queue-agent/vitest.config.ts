import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
export default defineConfig({
	test: {
		isolate: false,
		setupFiles: [
			fileURLToPath(
				new URL(
					"../../../../../test/setup/install-sqlite-provider.ts",
					import.meta.url,
				),
			),
		],
		environment: "node",
		include: ["test/**/*.test.ts", "contracts/**/*.test.ts"],
		testTimeout: Number(process.env.HOBO_TEST_TIMEOUT ?? 20_000),
		hookTimeout: Number(process.env.HOBO_TEST_TIMEOUT ?? 20_000),
	},
});
