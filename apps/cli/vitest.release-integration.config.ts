import { defineConfig, mergeConfig } from "vitest/config";
import { capVitestWorkers } from "../../scripts/ci/vitest-max-workers.mts";
import rootConfig from "../../vitest.config.js";
import {
	DEVELOPMENT_CEREMONY_TEST_FILES,
	RELEASE_CANDIDATE_TEST_FILES,
} from "./test/support/release-integration-test-files.js";

const { globalSetup, ...rootTest } = rootConfig.test ?? {};
const homeSetup = globalSetup?.filter((path) =>
	path.endsWith("hobo-test-homes.ts"),
);

export default mergeConfig(
	{ ...rootConfig, test: { ...rootTest, globalSetup: homeSetup } },
	defineConfig({
		test: {
			pool: "forks",
			fileParallelism: true,
			maxWorkers: capVitestWorkers(undefined),
			server: {
				deps: {
					external: [
						/\/packages\/(?!internal\/core\/(?:commands|app-loader)\/).*\/dist\//u,
						/[/\\]node_modules[/\\]typescript[/\\]/,
					],
				},
			},
			projects: [
				{
					extends: true,
					test: {
						name: "release-candidate",
						isolate: true,
						include: [...RELEASE_CANDIDATE_TEST_FILES],
					},
				},
				{
					extends: true,
					test: {
						name: "development-ceremony",
						isolate: true,
						include: [...DEVELOPMENT_CEREMONY_TEST_FILES],
						globalSetup: globalSetup?.filter(
							(path) => !homeSetup?.includes(path),
						),
					},
				},
			],
		},
	}),
);
