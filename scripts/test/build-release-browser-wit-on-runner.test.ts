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
	const fabricJob = (id: string) => {
		const fabric = read(".github/workflows/hobo-ci.yml");
		const start = fabric.indexOf(`\n  ${id}:\n`);
		expect(start, id).toBeGreaterThan(-1);
		const rest = fabric.slice(start + 1);
		const end = rest.slice(1).search(/\n {2}[A-Za-z0-9_-]+:\n/u);
		return end < 0 ? rest : rest.slice(0, end + 1);
	};

	it("runs browser-wit smoke as a privileged lane on its relay's runner for PRs and merge groups", () => {
		const entry = lane();
		expect(entry.events).toEqual(
			expect.arrayContaining(["pull_request", "merge_group"]),
		);
		expect(entry.timeout_minutes).toBe(45);
		expect(entry.needs.install).toBe(true);
		expect(entry.turbo).toBe(true);
		expect(entry.privileged?.permissions.packages).toBe("read");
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
		const privileged = fabricJob("lanes-privileged");
		expect(privileged).toContain("uses: ./.github/workflows/lane-bucket.yml");
		expect(privileged).toContain("privileged: true");
		expect(privileged).toContain("needs.route.result == 'success'");
		expect(privileged).toContain(
			"needs.route.outputs.lanes-any-privileged == 'true'",
		);
		expect(privileged).not.toContain("'agent37'");
		const bucket = read(".github/workflows/lane-bucket.yml");
		expect(bucket).toContain("runs-on: ${{ needs.relay-lane.outputs.runner }}");
		expect(bucket).toContain("ci-lanes.mts run");
	});

	it("keeps the deps-layer recovery token an input, never an environment value", () => {
		const recovery = read(".github/actions/ci-deps-recovery/action.yml");
		expect(recovery).toMatch(/materialize-ghcr-deps-layer\.mts/);
		expect(recovery).toMatch(/GITHUB_TOKEN: \$\{\{ inputs\.token \}\}/);
		expect(recovery).not.toMatch(/\$\{\{ env\.GITHUB_TOKEN \}\}/);
	});

	it("PR impact gate requires browser-wit smoke whenever it is planned", () => {
		expect(lane().jobs ?? []).toEqual([]);
		const gate = fabricJob("pr-gate");
		expect(gate).toContain(
			"needs: [relay-pr-gate, route, lanes, lanes-privileged]",
		);
		expect(gate).toContain(
			"PRIVILEGED_RESULT: ${{ needs.lanes-privileged.result }}",
		);
		expect(gate).toContain(
			"PRIVILEGED_ANY: ${{ needs.route.outputs.lanes-any-privileged }}",
		);
		expect(gate).toContain('case "$PRIVILEGED_ANY:$PRIVILEGED_RESULT" in');
		expect(gate).toContain("true:success|false:skipped) ;;");
	});
});
