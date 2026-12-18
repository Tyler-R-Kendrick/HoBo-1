import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { capVitestWorkers } from "../../../../../scripts/ci/vitest-max-workers.mts";

const ISOLATED = [
	"contracts/backend-swap.consumer.test.ts",
	"contracts/local-runner.pact.test.ts",
	"test/ci-store-contract.test.ts",
	"test/gh-relay-host.test.ts",
	"test/pact-broker.test.ts",
];

const setup = (name: string) =>
	fileURLToPath(new URL(`./test/setup/${name}`, import.meta.url));

const common = {
	environment: "node",
	setupFiles: [
		fileURLToPath(
			new URL(
				"../../../../../test/setup/install-sqlite-provider.ts",
				import.meta.url,
			),
		),
	],
	maxWorkers: capVitestWorkers(undefined),
	testTimeout: Number(process.env.HOBO_TEST_TIMEOUT ?? 10_000),
	hookTimeout: Number(process.env.HOBO_TEST_TIMEOUT ?? 10_000),
	restoreMocks: true,
	server: {
		deps: {
			inline: [/@alchemy\.run\//, /\/alchemy\//],
		},
	},
} as const;

export default defineConfig({
	test: {
		globalSetup: [setup("tmpfs-tmpdir.ts")],
		projects: [
			{
				test: { ...common, name: "isolated", isolate: true, include: ISOLATED },
			},
			{
				test: {
					...common,
					name: "shared",
					isolate: false,
					include: ["test/**/*.test.ts", "contracts/**/*.test.ts"],
					exclude: [...ISOLATED, "**/*.deep.test.ts"],
					setupFiles: [...common.setupFiles, setup("no-leaked-handles.ts")],
				},
			},
		],
	},
});
