import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { vitestWorkerLimit } from "./scripts/ci/vitest-max-workers.mts";

function targetsOnlyNonWasmFiles(argv: readonly string[]): boolean {
  const files = argv
    .slice(2)
    .filter((arg) => /\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(arg));
  return files.length > 0 && files.every((file) => !/wasm/iu.test(file));
}

function targetsOnlyPurePolicyFiles(argv: readonly string[]): boolean {
  const files = argv
    .slice(2)
    .filter((arg) => /\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(arg));
  return (
    files.length > 0 &&
    files.every((file) =>
      /(?:^|\/)test\/(?:relevant-check-policy|actions-policy)\.test\.ts$/u.test(
        file,
      ),
    )
  );
}

const skipPureRootSetup = targetsOnlyPurePolicyFiles(process.argv);

const skipWasmtimeWarmup =
  skipPureRootSetup ||
  process.env.HOBO_WASMTIME_BIN ||
  process.env.HOBO_TEST_WASMTIME_WARMUP === "0" ||
  targetsOnlyNonWasmFiles(process.argv);

export default defineConfig({
  test: {
    environment: "node",
    isolate: false,
    fileParallelism: true,
    pool: "threads",
    // The CI job's memory-derived cap (HOBO_TEST_MAX_WORKERS); unset, Vitest's
    // default. A package with no config of its own runs under this one, so this
    // is how it honours the cap. CI never exports VITEST_MAX_WORKERS: Vitest
    // lets that override every config, single-worker pins included.
    ...vitestWorkerLimit(undefined),
    // Warm the shared wasmtime toolchain cache once per run so wasm tests on
    // throwaway HOBO_HOME dirs don't each re-download under parallel load.
    // Absolute: vitest resolves globalSetup against the project root (cwd),
    // which is a package dir when running filtered test commands.
    globalSetup: skipPureRootSetup
      ? []
      : [
          // One root of throwaway HOBO_HOMEs for the run, removed when it ends
          // (test/setup/hobo-test-homes.ts; see the setup file below).
          fileURLToPath(
            new URL("./test/setup/hobo-test-homes.ts", import.meta.url),
          ),
          ...(skipWasmtimeWarmup
            ? []
            : [
                fileURLToPath(
                  new URL(
                    "./packages/internal/runtime/wasm/test/wasmtime-global-setup.ts",
                    import.meta.url,
                  ),
                ),
              ]),
        ],
    // Every test file gets a throwaway HOBO_HOME, so a test that omits an
    // explicit one cannot write into the developer's real ~/.hobo.
    setupFiles: skipPureRootSetup
      ? []
      : [
          fileURLToPath(
            new URL("./test/setup/isolate-hobo-home.ts", import.meta.url),
          ),
          fileURLToPath(
            new URL("./test/setup/install-sqlite-provider.ts", import.meta.url),
          ),
        ],
    // What a bare root run must not collect.
    //
    // Vitest's include glob is repo-wide, and without this the root config
    // reached files outside its intended scope, so `pnpm run test:smoke`
    // reported ~40 failures on a clean tree and no real regression could be
    // seen through the noise. The exclusions cover:
    //
    //  - `dist/` is build output. Every compiled `*.test.js` there is a second,
    //    staler copy of a source test that already runs, so collecting it doubles
    //    the suite and reports failures against code nobody edited.
    //  - `**/e2e/**` and `**/*.spec.ts` can contain suites for other runners.
    //    They are not run by this root config; for example, Bombadil browser
    //    specs run through their evaluation harness when present.
    //
    // The bare root run is still not the repo-wide gate — packages carry their
    // own vitest configs with their own environments and setup files, and running
    // them all in one process with `isolate: false` makes independent suites
    // interfere. `pnpm run test:all` (turbo, one config per package) is that gate;
    // this config backs `test:file`/`test:name`, which target one file or one test.
    exclude: [
      "**/node_modules/**",
      "**/.stryker-tmp/**",
      "external/**",
      "**/dist/**",
      ".claude/worktrees/**",
      "**/e2e/**",
      "**/*.spec.ts",
    ],
    // typescript.js is CJS, but its source mentions module syntax, so Vitest
    // inlines it: Vite transforms the whole compiler per worker and warns that
    // the typescript.js.map it names is not shipped.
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
