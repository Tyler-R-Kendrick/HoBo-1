import { fileURLToPath } from "node:url";
import base from "../../../../vitest.config.ts";

export default {
	...base,
	test: {
		...base.test,
		reporters: [{}],
		env: {
			HOBO_MUTATION_RESOLVER_SOURCE: fileURLToPath(
				new URL("./src/ports/resource-resolver.ts", import.meta.url),
			),
		},
	},
};
