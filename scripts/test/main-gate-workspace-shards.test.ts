import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

const root = join(import.meta.dirname, "..", "..");
const workflow = readFileSync(
	join(
		import.meta.dirname,
		"..",
		"..",
		"scripts/test/fixtures/legacy-hobo-fabric.yml",
	),
	"utf8",
);

describe("main full gate workspace tests", () => {
	it("checks out attestation and merge-queue inputs while its relay selects the runner", () => {
		const route = job("route");
		assert.equal(runsOn(route), "${{ needs.relay-route.outputs.runner }}");
		const trusted = route.indexOf("path: .ci-trusted");
		assert.ok(trusted > -1);
		assert.match(
			route.slice(0, trusted),
			/scripts\/ci\/verify-attestation\.mts/u,
		);
		assert.match(
			route.slice(0, trusted),
			/scripts\/ci\/merge-queue-reuse\.mts/u,
		);
		assert.doesNotMatch(
			route.slice(0, trusted),
			/packages\/internal\/ci\/core\/src\/fleet-overflow\.ts/u,
		);
		assert.doesNotMatch(
			route,
			/packages\/internal\/ci\/core\/src\/fleet\/capacity\.ts/u,
		);
		assert.doesNotMatch(route, /scripts\/ci\/route-runner\.mts/u);
	});

	it("plans workspace tests in main-gate-plan and runs them outside the S0 job", () => {
		const plan = job("main-gate-plan");
		const main = job("main-gate");
		assert.match(plan, /plan-main-workspace-shards\.mts/u);
		assert.match(
			plan,
			/^ {4}needs: \[relay-main-gate-plan, route, ci-runner-image\]$/mu,
		);
		assert.match(
			job("relay-main-gate-plan"),
			/^ {4}needs: \[route, ci-runner-image\]$/mu,
		);
		assert.doesNotMatch(plan, /pnpm-install\.mts/u);
		assert.match(plan, /HOBO_TURBO_INVOKER: mise/u);
		assert.match(plan, /install-toolchain: false/u);
		assert.match(plan, /main-gate-plan-\$\{\{ github\.sha \}\}/u);
		assert.match(main, /resolve-main-test-base\.mts/u);
		assert.match(main, /--external-workspace-tests/u);
		const verification = main.slice(
			main.indexOf("      - name: Verify agent plugin attestation"),
			main.indexOf("      - name: S0 gate set"),
		);
		assert.match(
			verification,
			/run: pnpm run agent-plugin:build && pnpm run agent-plugin:check -- --verify-attestation/u,
		);
		assert.match(verification, /GITHUB_TOKEN: \$\{\{ github\.token \}\}/u);
		assert.doesNotMatch(main, /name: Workspace tests/u);
		assert.doesNotMatch(main, /Plan main workspace test shards/u);
	});

	it("runs the planned workspace tests in one job", () => {
		const block = job("main_workspace_tests");
		assert.match(block, /name: Main workspace tests$/mu);
		assert.match(
			block,
			/^ {4}needs: \[relay-main_workspace_tests, route, ci-runner-image, main-gate-plan\]$/mu,
		);
		assert.match(
			block,
			/TESTS: \$\{\{ needs\.main-gate-plan\.outputs\.main_tests \}\}/u,
		);
		assert.doesNotMatch(block, /matrix|--shard=/u);
	});

	it("finishes after the gate, the plan (with its secret scan) and the workspace tests", () => {
		assert.match(
			job("main_gate_finish"),
			/needs: \[relay-main_gate_finish, route, main-gate, main-gate-plan, main_workspace_tests\]/u,
		);
		const plan = job("main-gate-plan");
		assert.match(plan, /betterleaks-main-scan\.mts --background/u);
		assert.match(plan, /betterleaks-main-scan\.mts --wait/u);
	});

	it("skips the gate and plans no workspace tests when the merge queue passed the tree", () => {
		assert.match(
			job("relay-main-gate"),
			/!cancelled\(\) && needs\.route\.result == 'success' && needs\.agent-plugin-provenance\.result == 'success' &&\s+github\.ref == 'refs\/heads\/main' &&\s+needs\.route\.outputs\.merge-queue-green != 'true' && \(/u,
		);
		const plan = job("main-gate-plan");
		assert.match(
			plan,
			/MAIN_REUSE_MERGE_QUEUE: \$\{\{ needs\.route\.outputs\.merge-queue-green \}\}/u,
		);
		assert.doesNotMatch(
			plan.slice(0, plan.indexOf("    steps:")),
			/merge-queue-green/u,
		);
		assert.doesNotMatch(job("relay-main-gate-plan"), /merge-queue-green/u);
		const route = job("route");
		assert.match(route, /scripts\/ci\/merge-queue-reuse\.mts/u);
		assert.match(route, /\.hobo\/ci\.json/u);
		assert.doesNotMatch(
			route,
			/reuse-merge-queue|HOBO_CI_MAIN_REUSE_MERGE_QUEUE/u,
		);
	});

	it("skips the workspace test job when the plan emits no shards", () => {
		const relay = job("relay-main_workspace_tests");
		assert.match(relay, /needs\.main-gate-plan\.outputs\.shards != '\[\]'/u);
		assert.match(relay, /needs\.main-gate-plan\.outputs\.shards != ''/u);
	});

	it("takes every main job's runner from its own relay job", () => {
		for (const name of [
			"main-gate-plan",
			"main-gate",
			"main_workspace_tests",
		]) {
			const block = job(name);
			assert.equal(
				runsOn(block),
				`\${{ needs.relay-${name}.outputs.runner }}`,
				name,
			);
			assert.match(
				block,
				new RegExp(
					`^ {4}if: \\$\\{\\{ !cancelled\\(\\) && needs\\.relay-${name}\\.result == 'success' \\}\\}$`,
					"mu",
				),
				name,
			);
			assert.match(
				job(`relay-${name}`),
				/^ {4}uses: relayrunner\/actions\/\.github\/workflows\/relay\.yml@[0-9a-f]{40}(?: # v\d+\.\d+\.\d+)?$/mu,
				name,
			);
		}
		assert.equal(
			runsOn(job("main_gate_finish")),
			"${{ needs.relay-main_gate_finish.outputs.runner }}",
		);
		assert.match(job("main_gate_finish"), /^ {4}permissions: \{\}$/mu);
		assert.doesNotMatch(job("main_gate_finish"), /^\s+(- )?uses: /mu);
		assert.doesNotMatch(job("main-gate-plan"), /shard_runner|reroute/u);
		assert.match(
			job("main-gate"),
			/^ {4}needs: \[relay-main-gate, route, ci-runner-image, agent-plugin-provenance\]$/mu,
		);
	});

	it("keeps the deps image off a main run the route sent away from the fleet", () => {
		const deps = JSON.parse(
			readFileSync(join(root, "scripts/ci/lanes/ci-deps-image.json"), "utf8"),
		);
		assert.deepEqual(deps.events, ["workflow_dispatch"]);
		const manual = spawnSync(
			"bash",
			["scripts/ci/lanes/ci-deps-image.scope.sh"],
			{
				cwd: root,
				env: {
					...process.env,
					EVENT_NAME: "workflow_dispatch",
					CI_BASE: "",
				},
			},
		);
		assert.equal(manual.status, 0);
		for (const event of ["push", "schedule"]) {
			const scope = spawnSync(
				"bash",
				["scripts/ci/lanes/ci-deps-image.scope.sh"],
				{ cwd: root, env: { ...process.env, EVENT_NAME: event, CI_BASE: "" } },
			);
			assert.equal(scope.status, 78, event);
		}
		assert.match(
			job("route"),
			/- name: Plan the lanes\n {8}id: plan\n {8}if: github\.event_name == 'pull_request' \|\| github\.event_name == 'merge_group' \|\| github\.event_name == 'workflow_dispatch'\n/u,
		);
		for (const id of ["lanes", "lanes-privileged"])
			assert.match(
				job(id),
				/^ {4}if: \$\{\{ !cancelled\(\) && needs\.route\.result == 'success' && needs\.route\.outputs\.lanes-any(?:-privileged)? == 'true' \}\}$/mu,
				id,
			);
		const plan = job("main-gate-plan");
		const check = plan.slice(
			plan.indexOf("      - name: Check current local deps image"),
			plan.indexOf("      - name: Login to GHCR for read-only cache"),
		);
		assert.match(check, /"\$\{HOBO_CI_PNPM_STORE_MOUNTED:-\}" != "1"/u);
		assert.match(check, /echo "current=true" >> "\$GITHUB_OUTPUT"/u);
		for (const name of [
			"Login to GHCR for read-only cache",
			"Resolve local or GHCR deps image",
			"Verify deps image under job mount",
			"Promote verified deps image",
		]) {
			const step = plan.slice(plan.indexOf(`      - name: ${name}`));
			assert.match(
				step.slice(0, step.indexOf("\n      - name:", 1)),
				/if: steps\.deps-current\.outputs\.current != 'true'/u,
				name,
			);
		}
		assert.doesNotMatch(job("main_workspace_tests"), /ci-deps-image/u);
		assert.match(
			job("main_workspace_tests"),
			/^ {4}needs: \[relay-main_workspace_tests, route, ci-runner-image, main-gate-plan\]$/mu,
		);
	});

	it("takes no routing choice from a dispatch or a repository variable", () => {
		assert.match(workflow, /^ {2}workflow_dispatch:\n\n/mu);
		assert.doesNotMatch(workflow, /inputs\.route/u);
		assert.doesNotMatch(workflow, /vars\.HOBO_CI_/u);
	});
});

/** One job's block of the workflow, up to the next job. */
function job(name: string): string {
	const lines = workflow.split("\n");
	const start = lines.indexOf(`  ${name}:`);
	assert.ok(start > -1, name);
	const next = lines.findIndex(
		(line, index) => index > start && /^ {2}[A-Za-z0-9_-]+:$/u.test(line),
	);
	return lines.slice(start, next === -1 ? undefined : next).join("\n");
}

function runsOn(block: string): string | undefined {
	return /^ {4}runs-on: (.*)$/mu.exec(block)?.[1];
}
