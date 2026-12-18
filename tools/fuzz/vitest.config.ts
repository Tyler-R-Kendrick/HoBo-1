import { fileURLToPath } from "node:url";
import base from "../../vitest.config.ts";

const config: typeof base = {
	...base,
	test: {
		...base.test,
		globalSetup: [
			fileURLToPath(
				new URL("../../test/setup/hobo-test-homes.ts", import.meta.url),
			),
		],
	},
};

export default config;
