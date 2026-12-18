import { fileURLToPath } from "node:url";
import { mergeConfig } from "vitest/config";
import { capVitestWorkers } from "../../../../../scripts/ci/vitest-max-workers.mts";
import root from "../../../../../vitest.config.ts";

export default mergeConfig(root, {
	test: {
		maxWorkers: capVitestWorkers(
			process.env.HOBO_ALCHEMY_AWS_EMULATOR === "1" ? 4 : 1,
		),
		setupFiles: [
			fileURLToPath(new URL("./test/alchemy-home.setup.ts", import.meta.url)),
		],
	},
});
