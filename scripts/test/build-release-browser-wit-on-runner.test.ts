import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadLanes } from "../ci/ci-lanes.mts";
import { loadReleasePathFilters } from "../lib/release-path-filters.mts";

describe("release browser-wit runner smoke", () => {
	it("CI script preflights wit then runs site prebuild and examples:runtime", () => {
		const source = readFileSync(
			join(
				import.meta.dirname,
				"..",
				"release/build-release-browser-wit-on-runner.mts",
			),
			"utf8",
		);
		expect(source).toMatch(/assertReleasePagesBrowserRuntimeWit/);
		expect(source).toMatch(/releaseSitePrebuildTurboArgs/);
		expect(source).toMatch(/examples:runtime/);
		expect(source).toMatch(/exitSpawnFailClosed/);
		expect(source).toMatch(/purgeColdComponentizeState/);
		expect(source).toMatch(/assertComponentizeProof/);
		expect(source).toMatch(/HOBO_BROWSER_WIT_FORCE_COMPONENTIZE/);
		expect(source).not.toMatch(/build\.status \?\? 0/);
	});

	const root = join(import.meta.dirname, "..", "..");
	const read = (path: string) => readFileSync(join(root, path), "utf8");
	const lane = () => {
		const found = loadLanes(join(root, "scripts/ci/lanes")).find(
			(candidate) => candidate.id === "release-pages-browser-wit-smoke",
		);
		expect(found).toBeDefined();
		if (!found) throw new Error("missing lane release-pages-browser-wit-smoke");
		return found;
	};
	it("offers the forced cold build as an unprivileged manual verification", () => {
		const entry = lane();
		expect(entry.events).toEqual(["workflow_dispatch"]);
		expect(entry.timeout_minutes).toBe(45);
		expect(entry.needs.install).toBe(true);
		expect(entry.turbo).toBe(true);
		expect(entry.privileged).toBeNull();
		expect(entry.paths).toEqual(loadReleasePathFilters(root));
		const script = read("scripts/ci/lanes/release-pages-browser-wit-smoke.sh");
		expect(script).toContain(
			'export HOBO_RELEASE_CHECKOUT_REF="${GITHUB_SHA:-$(git rev-parse HEAD)}"',
		);
		expect(script).toContain("export HOBO_TURBO_CONCURRENCY=1");
		expect(script).toContain(
			"node --no-warnings scripts/release/build-release-browser-wit-on-runner.mts",
		);
		expect(script).not.toContain("XDG_CACHE_HOME");
		expect(script).not.toContain("'agent37'");
	});

	it("keeps the deps-layer recovery token an input, never an environment value", () => {
		const recovery = read(".github/actions/ci-deps-recovery/action.yml");
		expect(recovery).toMatch(/materialize-ghcr-deps-layer\.mts/);
		expect(recovery).toMatch(/GITHUB_TOKEN: \$\{\{ inputs\.token \}\}/);
		expect(recovery).not.toMatch(/\$\{\{ env\.GITHUB_TOKEN \}\}/);
	});

	it("validates the built browser runtime before Pages deployment", () => {
		expect(read("scripts/release/build-release-site-prebuild.mts")).toContain(
			"assertReleasePagesBrowserRuntimeWit(root, checkoutRef)",
		);
		expect(read("scripts/release/deploy-site.mts")).toContain(
			"examples/runtime/manifest.json missing",
		);
	});
});
