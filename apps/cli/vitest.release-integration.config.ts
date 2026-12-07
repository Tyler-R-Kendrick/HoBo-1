import { defineConfig, mergeConfig } from "vitest/config";
import { capVitestWorkers } from "../../scripts/ci/vitest-max-workers.mts";
import rootConfig from "../../vitest.config.js";
import { RELEASE_INTEGRATION_TEST_FILES } from "./test/support/release-integration-test-files.js";

export default mergeConfig(
	rootConfig,
	defineConfig({
		test: {
			pool: "forks",
			fileParallelism: true,
			maxWorkers: capVitestWorkers(undefined),
			server: {
				deps: {
					external: [
						/\/packages\/(?!core\/commands\/).*\/dist\//u,
						/[/\\]node_modules[/\\]typescript[/\\]/,
					],
				},
			},
			projects: [
				{
					extends: true,
					test: {
						name: "release-integration",
						isolate: true,
						include: [...RELEASE_INTEGRATION_TEST_FILES],
					},
				},
			],
		},
	}),
);
