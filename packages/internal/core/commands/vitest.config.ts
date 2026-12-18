import { fileURLToPath } from "node:url";
import { mergeConfig } from "vitest/config";
import core from "../../../../scripts/ci/vitest-core.js";
export default mergeConfig(core, {
	test: {
		globalSetup: [
			fileURLToPath(new URL("./test/support/run-scratch.ts", import.meta.url)),
		],
	},
});
