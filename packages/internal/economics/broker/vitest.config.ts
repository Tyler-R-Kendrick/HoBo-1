import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { vitestWorkerLimit } from "../../../../scripts/ci/vitest-max-workers.mts";

function targetsOnlyOracleFiles(argv: readonly string[]): boolean {
	const files = argv
		.slice(2)
		.filter((arg) => /\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(arg));
	return (
		files.length > 0 &&
		files.every((file) => /\.oracle\.test\.[cm]?[jt]sx?$/u.test(file))
	);
}

const skipRootSetup = targetsOnlyOracleFiles(process.argv);

export default defineConfig({
	test: {
		environment: "node",
		isolate: false,
		fileParallelism: true,
		pool: "threads",
		...vitestWorkerLimit(undefined),
		globalSetup: skipRootSetup
			? []
			: [
					fileURLToPath(
						new URL(
							"../../../../test/setup/hobo-test-homes.ts",
							import.meta.url,
						),
					),
				],
		setupFiles: skipRootSetup
			? []
			: [
					fileURLToPath(
						new URL(
							"../../../../test/setup/isolate-hobo-home.ts",
							import.meta.url,
						),
					),
					fileURLToPath(
						new URL(
							"../../../../test/setup/install-sqlite-provider.ts",
							import.meta.url,
						),
					),
				],
		server: {
			deps: {
				external: [/\/node_modules\/(?:.*\/)?typescript\/lib\/typescript\.js$/],
			},
		},
		testTimeout: Number(process.env.HOBO_TEST_TIMEOUT ?? 10_000),
		hookTimeout: Number(process.env.HOBO_TEST_TIMEOUT ?? 10_000),
		coverage: { enabled: false },
		reporters: ["dot"],
	},
});
