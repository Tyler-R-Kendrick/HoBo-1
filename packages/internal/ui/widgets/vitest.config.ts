import { mergeConfig } from "vitest/config";
import root from "../../../../vitest.config.ts";

export default mergeConfig(root, {
	esbuild: { jsx: "automatic" },
	test: { include: ["test/**/*.test.ts", "test/**/*.test.tsx"] },
});
