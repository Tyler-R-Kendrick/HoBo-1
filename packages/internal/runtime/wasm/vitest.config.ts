import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { vitestWorkerLimit } from "../../../../scripts/ci/vitest-max-workers.mts";

const skipWasmtimeWarmup =
	process.env.HOBO_WASMTIME_BIN ||
	process.env.HOBO_TEST_WASMTIME_WARMUP === "0";

export default defineConfig({
	test: {
		environment: "node",
		isolate: false,
		fileParallelism: true,
		pool: "threads",
		...vitestWorkerLimit(undefined),
		globalSetup: [
			fileURLToPath(
				new URL("../../../../test/setup/hobo-test-homes.ts", import.meta.url),
			),
			...(skipWasmtimeWarmup
				? []
				: [
						fileURLToPath(
							new URL("./test/wasmtime-global-setup.ts", import.meta.url),
						),
					]),
		],
		setupFiles: [
			fileURLToPath(
				new URL(
					"../../../../test/setup/isolate-hobo-home.ts",
					import.meta.url,
				),
			),
		],
		testTimeout: Number(process.env.HOBO_TEST_TIMEOUT ?? 10_000),
		hookTimeout: Number(process.env.HOBO_TEST_TIMEOUT ?? 10_000),
		coverage: { enabled: false },
		reporters: ["dot"],
	},
});
