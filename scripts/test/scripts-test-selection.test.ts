import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
	RELEASE_CONTRACT_TESTS,
	readScriptsRepo,
	SCRIPTS_TEST,
	SCRIPTS_TEST_SHARDS,
	scriptsTests,
	selectScriptsTests,
	shardCount,
} from "../ci/scripts-test-selection.mts";
import { testRunner } from "./support/test-runner.ts";

const { describe, it } = await testRunner();

const repo = readScriptsRepo();
const releaseContract = readFileSync(
	"scripts/ci/lanes/release-contract.sh",
	"utf8",
);
const releaseOciLane = readFileSync(
	"scripts/ci/lanes/release-oci-live.sh",
	"utf8",
);

function affected(changed: readonly string[]): readonly string[] {
	const selection = selectScriptsTests(changed, repo);
	assert.equal(
		selection.mode,
		"affected",
		selection.mode === "all" ? selection.reason : "",
	);
	return selection.mode === "affected" ? selection.tests : [];
}

describe("scripts test selection", () => {
	it("runs every scripts test when shared test infrastructure changes", () => {
		for (const path of [
			"package.json",
			"pnpm-lock.yaml",
			"tsconfig.base.json",
			"vitest.config.ts",
			"scripts/test/support/test-runner.ts",
			"scripts/dev/run-tests.ts",
			"scripts/lib/unit-test-selection.ts",
			"scripts/ci/scripts-test-selection.mts",
			"scripts/ci/dependent-tests.mts",
			"scripts/ci/lanes/scripts-tests.sh",
			"test/setup/isolate-hobo-home.ts",
			"packages/internal/runtime/wasm/test/wasmtime-global-setup.ts",
		])
			assert.equal(selectScriptsTests([path], repo).mode, "all", path);
	});

	it("runs every scripts test for a test-side or workflow path no test traces", () => {
		const bare = {
			files: new Set(["scripts/test/a.test.ts"]),
			read: () => undefined,
			workspaces: [],
		};
		for (const path of [
			"scripts/test/fixtures/never-read.json",
			".github/never-read/x.yml",
		])
			assert.equal(selectScriptsTests([path], bare).mode, "all", path);
		assert.deepEqual(selectScriptsTests(["scripts/lib/x.mts"], bare), {
			mode: "affected",
			tests: [],
			reasons: new Map(),
		});
	});

	it("selects a changed test, the tests that import a changed module and the tests that read a changed file", () => {
		const changedTest = affected(["scripts/test/read-stdin.test.ts"]);
		assert.ok(changedTest.includes("scripts/test/read-stdin.test.ts"));
		assert.ok(changedTest.includes("scripts/test/script-test-runners.test.ts"));
		assert.ok(
			affected(["scripts/lib/release-version.mts"]).includes(
				"scripts/test/release-version.test.ts",
			),
		);
		assert.ok(
			affected([".github/workflows/pricing-ci.yml"]).includes(
				"scripts/test/workflow-job-timeouts.test.ts",
			),
		);
		assert.ok(
			affected(["scripts/ci/lanes/workspace-tests.sh"]).includes(
				"scripts/test/ci-lanes.test.ts",
			),
		);
	});

	it("keeps harness verification manual for affected selections and full fallbacks", () => {
		const harness = "scripts/test/merge-group-gate.test.ts";
		const product = "scripts/test/release-version.test.ts";
		assert.ok(scriptsTests(repo).includes(harness));
		assert.ok(!scriptsTests(repo, true).includes(harness));
		assert.ok(scriptsTests(repo, true).includes(product));
		const selection = selectScriptsTests([harness, product], repo, true);
		assert.equal(selection.mode, "affected");
		assert.ok(selection.tests.includes(product));
		assert.ok(!selection.tests.includes(harness));
		assert.equal(
			selectScriptsTests(["pnpm-lock.yaml"], repo, true).mode,
			"all",
		);
	});

	it("keeps the full CLI deploy rehearsal manual and the SDK overlay contract in integration", () => {
		const rehearsal =
			"scripts/test/stage-release-oci-app.deploy-integration.test.ts";
		const product = "scripts/test/npm-publish-install.test.ts";
		assert.ok(scriptsTests(repo).includes(rehearsal));
		const integration = scriptsTests(repo, true);
		assert.ok(!integration.includes(rehearsal));
		assert.ok(integration.includes(product));
		const selected = selectScriptsTests(
			["scripts/release/stage-release-oci-app.mts"],
			repo,
			true,
		);
		assert.equal(selected.mode, "affected");
		assert.ok(selected.tests.includes(product));
		assert.ok(!selected.tests.includes(rehearsal));
	});
	it("skips the lane for a change no scripts test reaches", () => {
		assert.deepEqual(affected(["notes/never-read.txt"]), []);
	});

	it("owns each release contract test in the scripts lane, selected by every release-contract path", () => {
		for (const test of RELEASE_CONTRACT_TESTS) {
			assert.ok(SCRIPTS_TEST.test(test), test);
			assert.ok(repo.files.has(test), test);
		}
		for (const path of ["deploy/release/mise.toml", "version.json"]) {
			const tests = affected([path]);
			for (const test of RELEASE_CONTRACT_TESTS)
				assert.ok(tests.includes(test), `${path} misses ${test}`);
		}
		assert.doesNotMatch(releaseContract, /vitest run|--test\b/u);
		const vitestRuns = [
			...releaseOciLane.matchAll(/vitest run ([^\n|]+)/gu),
		].map(([, args = ""]) => args.trim());
		assert.deepEqual(vitestRuns, [
			"scripts/test/release-oci-image-contract.test.ts",
		]);
		assert.match(
			releaseOciLane,
			/HOBO_RELEASE_OCI_CONTRACT=live HOBO_RELEASE_OCI_IMAGE_ID="\$id" \\\n\s+pnpm exec vitest run scripts\/test\/release-oci-image-contract\.test\.ts/u,
		);
	});

	it("chooses shards by the share of the suite it runs", () => {
		assert.equal(shardCount(0, 300), 0);
		assert.equal(shardCount(1, 300), 1);
		assert.equal(shardCount(75, 300), 1);
		assert.equal(shardCount(76, 300), 2);
		assert.equal(shardCount(226, 300), SCRIPTS_TEST_SHARDS);
		assert.equal(shardCount(300, 300), SCRIPTS_TEST_SHARDS);
	});
});
