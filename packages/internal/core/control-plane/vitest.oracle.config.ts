import { createRequire } from "node:module";
import { defineConfig } from "vitest/config";

const fromContracts = createRequire(
	new URL("../policy/package.json", import.meta.url),
);
const fromCloud = createRequire(import.meta.url);

export default defineConfig({
	resolve: {
		alias: [
			{
				find: /^@hobo\/policy$/,
				replacement: fromContracts.resolve("@hobo/policy"),
			},
			{ find: /^@hobo\/core$/, replacement: fromCloud.resolve("@hobo/core") },
		],
	},
	test: { include: ["test/**/*.oracle.test.ts"] },
});
