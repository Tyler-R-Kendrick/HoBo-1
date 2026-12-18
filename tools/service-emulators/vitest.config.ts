import { mergeConfig } from "vitest/config";
import root from "../../vitest.config.ts";

export default mergeConfig(root, {
	test: {
		server: {
			deps: {
				external: [/\/packages\/(?!internal\/core\/commands\/).*\/dist\//u],
			},
		},
	},
});
