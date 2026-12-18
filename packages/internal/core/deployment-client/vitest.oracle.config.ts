import { createRequire } from "node:module";
import { defineConfig, mergeConfig } from "vitest/config";
import core from "../../../../scripts/ci/vitest-core.js";

const fromContracts = createRequire(
	new URL("../policy/package.json", import.meta.url),
);
const fromCli = createRequire(import.meta.url);

export default mergeConfig(
	core,
	defineConfig({
		resolve: {
			alias: [
				{
					find: /^@hobo\/policy$/,
					replacement: fromContracts.resolve("@hobo/policy"),
				},

				{
					find: /^@hobo\/bindles$/,
					replacement: fromCli.resolve("@hobo/bindles"),
				},
				{
					find: /^@hobo\/control-plane$/,
					replacement: fromCli.resolve("@hobo/control-plane"),
				},
				{
					find: /^@hobo\/economics-broker$/,
					replacement: fromCli.resolve("@hobo/economics-broker"),
				},
				{ find: /^@hobo\/core$/, replacement: fromCli.resolve("@hobo/core") },
			],
		},
		test: { include: ["test/**/*.oracle.test.ts"] },
	}),
);
