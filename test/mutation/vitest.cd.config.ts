/**
 * Vitest config for the CD mutation lane (`stryker.cd.conf.json`). Like
 * `vitest.mutation.config.ts`, it skips the root config's wasmtime global
 * setup and its repo-wide include glob. It collects only the suites
 * that exercise the mutated modules: the @hobo/cd decision tests, the
 * resolver-component guards, and the CD conformance kit.
 */
import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		environment: "node",
		isolate: false,
		pool: "threads",
		include: [
			"packages/internal/cd/core/test/{placement,fanout,verification,reconcile,agent,freight}/**/*.test.ts",
			"packages/internal/cd/resolver-components/test/**/*.test.ts",
			"examples/cd-conformance-kit/test/**/*.test.ts",
		],
		exclude: [
			"**/node_modules/**",
			"**/dist/**",
			"**/*-load.test.ts",
			"**/cue*.test.ts",
			"packages/internal/cd/resolver-components/test/conformance.test.ts",
			"packages/internal/cd/resolver-components/test/contracts.pact.test.ts",
			"packages/internal/cd/resolver-components/test/wit-and-build.test.ts",
		],
		testTimeout: 20_000,
		hookTimeout: 20_000,
		coverage: { enabled: false },
		reporters: [],
	},
});
