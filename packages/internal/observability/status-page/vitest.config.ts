import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";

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
		exclude: [...configDefaults.exclude, "**/*.deep.test.ts"],
	},
});
