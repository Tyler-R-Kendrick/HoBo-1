import { createRequire } from "node:module";
import { defineConfig } from "vitest/config";

const fromContracts = createRequire(
	new URL("../../core/policy/package.json", import.meta.url),
);
const fromCi = createRequire(import.meta.url);

export default defineConfig({
	resolve: {
		alias: [
			{
				find: /^@hobo\/policy$/,
				replacement: fromContracts.resolve("@hobo/policy"),
			},
			{ find: /^@hobo\/core$/, replacement: fromCi.resolve("@hobo/core") },
			{
				find: /^@hobo\/economics-pricing$/,
				replacement: fromCi.resolve("@hobo/economics-pricing"),
			},
		],
	},
	test: { environment: "node", include: ["test/**/*.oracle.test.ts"] },
});
