import { fileURLToPath } from "node:url";
import { mergeConfig } from "vitest/config";
import root from "../../../../../vitest.config.ts";

export default mergeConfig(root, {
	test: {
		setupFiles: [
			fileURLToPath(
				new URL(
					"../../../../../test/setup/install-sqlite-provider.ts",
					import.meta.url,
				),
			),
		],
		exclude: ["**/*.deep.test.ts"],
	},
});
