import { defineConfig, mergeConfig } from "vitest/config";
import rootConfig from "../../vitest.config.js";
import { vitestWorkerLimit } from "./vitest-max-workers.mts";

const config = mergeConfig(
	rootConfig,
	defineConfig({
		test: {
			...vitestWorkerLimit(process.env.CI ? 1 : undefined),
			isolate: false,
			server: { deps: { external: [/[/\\]node_modules[/\\]typescript[/\\]/] } },
		},
	}),
);

config.test = {
	...config.test,
	globalSetup: [config.test?.globalSetup ?? []]
		.flat()
		.filter((setup) => !setup.endsWith("wasmtime-global-setup.ts")),
};

export default config;
