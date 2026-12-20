import { defineConfig } from "vitest/config";
import { vitestWorkerLimit } from "../../../../scripts/ci/vitest-max-workers.mts";

export default defineConfig({
	test: {
		environment: "node",
		isolate: false,
		fileParallelism: true,
		pool: "threads",
		...vitestWorkerLimit(undefined),
		testTimeout: Number(process.env.HOBO_TEST_TIMEOUT ?? 10_000),
		hookTimeout: Number(process.env.HOBO_TEST_TIMEOUT ?? 10_000),
		coverage: { enabled: false },
		reporters: ["dot"],
	},
});
