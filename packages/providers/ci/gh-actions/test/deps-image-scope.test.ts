import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { evaluateExpression } from "../../../../../scripts/ci/attested-jobs.mts";

const root = join(import.meta.dirname, "..", "..", "..", "..", "..");
const workflow = parse(
	readFileSync(join(root, ".github/workflows/hobo-ci.yml"), "utf8"),
);
const publisher = parse(
	readFileSync(join(root, ".github/workflows/ci-deps-publish.yml"), "utf8"),
);
const depsJob = workflow.jobs["ci-deps-image"];
const prGate = workflow.jobs["pr-gate"];
const prPlan = workflow.jobs.pr_gate_plan;
const prValidation = workflow.jobs.pr_gate_validation;
const workspaceTests = workflow.jobs.workspace_tests;
const prAffected = workflow.jobs.pr_affected;
const mainGate = workflow.jobs["main-gate"];
const mainPlan = workflow.jobs["main-gate-plan"];

function publisherInputs(conclusion: string, event = "workflow_run") {
	return (path: string) => {
		switch (path) {
			case "github.repository":
				return "Hobo-Labs/HoBo";
			case "github.event_name":
				return event;
			case "github.event.workflow_run.conclusion":
				return conclusion;
			case "needs.route.result":
				return "success";
			case "needs.runner-image.result":
				return "success";
			default:
				throw new Error(`unexpected publisher input: ${path}`);
		}
	};
}

function publisherCondition(
	expression: string,
	conclusion: string,
	event?: string,
) {
	return evaluateExpression(expression, publisherInputs(conclusion, event));
}

function publisherGroup(group: string, conclusion: string) {
	return group.replace(/\$\{\{(.*?)\}\}/gu, (_match, expression: string) =>
		String(evaluateExpression(expression.trim(), publisherInputs(conclusion))),
	);
}

describe("CI deps image push scope", () => {
	it("is its own job on pull requests and steps of the plan job on every main run", () => {
		// Finding 154: on main the check takes seconds, and as a job it cost a
		// fourth trunk pickup. Still no commit file-list filtering.
		// The route job (#2022) gates pull-request work before it queues.
		expect(depsJob.if).toBe(
			"${{ !cancelled() && needs.route.result == 'success' && github.event_name == 'pull_request' }}",
		);
		expect(mainPlan.if).toContain(
			"(github.event_name == 'push' && github.ref == 'refs/heads/main') ||",
		);
		expect(mainPlan.if).toContain("github.event_name == 'schedule'");
		expect(mainPlan.if).toContain("github.event_name == 'workflow_dispatch'");
		expect(mainPlan.if).not.toContain("github.event.commits");
		expect(mainPlan.if).not.toContain("merge_group");
		const names = mainPlan.steps.map((step) => step.name);
		expect(names).toContain("Compute deps key");
		expect(names).toContain("Promote verified deps image");
		expect(JSON.stringify(mainPlan)).not.toContain("build-deps.sh");
	});

	it("skips resolution, promotion and building when the local label already matches", () => {
		const names = depsJob.steps.map((step) => step.name);
		expect(names.indexOf("Check current local deps image")).toBe(
			names.indexOf("Compute deps key") + 1,
		);
		const current = depsJob.steps.find(
			(step) => step.name === "Check current local deps image",
		);
		expect(current.run).toContain("docker image inspect hobo-ci-deps:local");
		expect(current.run).toContain("hobo.ci.deps-key");
		expect(current.run).toContain('echo "current=${current}"');
		for (const name of [
			"Resolve local or GHCR deps image",
			"Build deps image and verify offline install",
			"Verify deps image under job mount",
		]) {
			const step = depsJob.steps.find((candidate) => candidate.name === name);
			expect(step.if).toContain("steps.current.outputs.current != 'true'");
		}
		const planNames = mainPlan.steps.map((step) => step.name);
		expect(planNames.indexOf("Check current local deps image")).toBe(
			planNames.indexOf("Compute deps key") + 1,
		);
		for (const name of [
			"Login to GHCR for read-only cache",
			"Resolve local or GHCR deps image",
			"Verify deps image under job mount",
			"Promote verified deps image",
		]) {
			const step = mainPlan.steps.find((candidate) => candidate.name === name);
			expect(step.if).toContain("steps.deps-current.outputs.current != 'true'");
		}
	});

	it("keeps all registry writes out of HoBo CI", () => {
		expect(depsJob.permissions).toEqual({
			contents: "read",
			packages: "read",
		});
		expect(JSON.stringify(depsJob)).not.toContain("docker push");
		expect(JSON.stringify(depsJob)).not.toContain("--cache-to");
	});

	it("logs in for the read-only cache only when a token exists", () => {
		const login = depsJob.steps.find(
			(step) => step.name === "Login to GHCR for read-only cache",
		);
		expect(login.if).not.toContain("env.GHCR_TOKEN");
		expect(login.if).toContain("steps.scope.outputs.run == 'true'");
		expect(login.if).toContain("steps.current.outputs.current != 'true'");
		const resolve = depsJob.steps.find(
			(step) => step.name === "Resolve local or GHCR deps image",
		);
		expect(login.env.GHCR_TOKEN).toBe("${{ secrets.GITHUB_TOKEN }}");
		expect(login.run).toContain("docker login ghcr.io");
		expect(login.run).toContain("--password-stdin");
		expect(depsJob.steps.indexOf(login)).toBe(
			depsJob.steps.indexOf(resolve) - 1,
		);
	});

	it("publishes separately from routed PR validation", () => {
		expect(publisher.on.workflow_run).toEqual({
			workflows: ["HoBo CI Fabric"],
			types: ["completed"],
			branches: ["main"],
		});
		expect(publisher.on.workflow_dispatch).toBeNull();
		const job = publisher.jobs.publish;
		// Per job, so the worker image build is never cancelled with it. Keyed by
		// the CI run's conclusion (finding 113): a skipped completion must not
		// cancel a publish a green run started.
		expect(publisher.concurrency).toBeUndefined();
		expect(job.concurrency["cancel-in-progress"]).toBe(false);
		expect(job.concurrency.group).toContain("ci-deps-publish-");
		expect(job.concurrency.group).toContain("github.repository");
		expect(publisherGroup(job.concurrency.group, "cancelled")).not.toBe(
			publisherGroup(job.concurrency.group, "success"),
		);
		expect(job.concurrency).toEqual({
			group:
				"ci-deps-publish-${{ github.repository }}-${{ github.event.workflow_run.conclusion == 'cancelled' && 'cancelled' || github.event_name }}",
			"cancel-in-progress": false,
		});
		expect(job["timeout-minutes"]).toBe(40);
		// PR validation follows the chosen fleet or hosted runner; the publisher
		// alone promotes the box's image after a green main run.
		expect(depsJob.if).toContain("github.event_name == 'pull_request'");
		expect(depsJob["runs-on"]).toBe("${{ needs.route.outputs.runner }}");
		expect(depsJob.if).toContain("needs.route.result == 'success'");
		expect(job.needs).toEqual(["route", "runner-image"]);
		expect(job["runs-on"]).not.toContain("needs.route.outputs.runner");
		expect(job["runs-on"]).toBe("ubuntu-24.04");
		expect(job.if).toContain("needs.route.result == 'success'");
		expect(mainPlan["runs-on"]).toBe("${{ needs.route.outputs.runner }}");
		expect(JSON.stringify(mainPlan.steps)).toContain(
			'\\"${HOBO_CI_PNPM_STORE_MOUNTED:-}\\" != \\"1\\"',
		);
		expect(job.permissions).toEqual({ contents: "read", packages: "write" });
		expect(publisherCondition(job.if, "success")).toBe(true);
		expect(publisherCondition(job.if, "failure")).toBe(true);
		expect(publisherCondition(job.if, "cancelled")).toBe(false);
		expect(publisherCondition(job.if, "", "workflow_dispatch")).toBe(true);
		expect(job.if).toContain(
			'contains(fromJSON(\'["success","failure"]\'), github.event.workflow_run.conclusion)',
		);
		expect(job.if).not.toContain('cancelled"');
		expect(job.steps[0].with.ref).toContain(
			"github.event.workflow_run.head_sha",
		);
		expect(job.steps[1].run).toBe(
			"bash packages/providers/ci/gh-actions/deploy/ci-runner/deps/publish-deps.sh",
		);
	});

	it("routes the PR deps build to an available Docker runner without promoting it", () => {
		const expression = depsJob["runs-on"].slice(3, -2).trim();
		const selected = (tier: string, runner: string, box: string) => {
			return evaluateExpression(expression, (path) => {
				if (path === "needs.route.outputs.tier") return tier;
				if (path === "needs.route.outputs.runner") return runner;
				if (path === "needs.route.outputs.box_runner") return box;
				throw new Error(`unexpected route input: ${path}`);
			});
		};
		expect(selected("fleet", "hobo", "hobo-local-host")).toBe("hobo");
		expect(selected("fleet", "hobo", "")).toBe("hobo");
		expect(selected("github", "ubuntu-24.04", "")).toBe("ubuntu-24.04");
		expect(selected("local", "hobo-local-host", "")).toBe("hobo-local-host");
		expect(selected("", "", "")).toBe("");
		expect(depsJob.needs).toEqual(["route"]);
		const build = depsJob.steps.find(
			(step) => step.name === "Build deps image and verify offline install",
		);
		expect(build.run).toContain("build-deps.sh --no-promote");
		expect(depsJob.permissions).toEqual({ contents: "read", packages: "read" });
		expect(JSON.stringify(depsJob)).not.toContain("docker push");
	});

	it("publishes the worker image after a finished main run when GHCR lacks it", () => {
		// Finding 113: a dropped main push's image change is built by no later
		// push, and release jobs on ARC pull the worker from GHCR.
		const job = publisher.jobs["runner-image"];
		expect(publisherCondition(job.if, "success")).toBe(true);
		expect(publisherCondition(job.if, "failure")).toBe(true);
		expect(publisherCondition(job.if, "cancelled")).toBe(false);
		expect(publisherCondition(job.if, "", "workflow_dispatch")).toBe(true);
		expect(job.if).toContain(
			'contains(fromJSON(\'["success","failure"]\'), github.event.workflow_run.conclusion)',
		);
		expect(job.if).not.toContain('cancelled"');
		expect(job.concurrency["cancel-in-progress"]).toBe(false);
		expect(job["runs-on"]).toBe("${{ needs.route.outputs.runner }}");
		expect(job.permissions).toEqual({ contents: "read", packages: "write" });
		expect(job.steps[0].with.ref).toContain(
			"github.event.workflow_run.head_sha",
		);
		const named = (name: string) =>
			job.steps.find((step: { name?: string }) => step.name === name);
		expect(named("Ask GHCR for this commit's worker image").run).toBe(
			"node --no-warnings scripts/ci/ensure-ci-worker-image.mts --published-status",
		);
		const build = named(
			"Build the worker image from this commit and publish it",
		);
		expect(build.if).toBe("steps.status.outputs.ghcr != 'true'");
		// Never publish an image a pull request left under this tag on the box:
		// force the untag, and stop if the tag survives.
		expect(build.run).toContain('docker image rm -f "$tag"');
		expect(build.run.indexOf("docker image rm -f")).toBeLessThan(
			build.run.indexOf("ensure-ci-worker-image.mts"),
		);
		expect(build.run).toContain("Worker image tag still present");
		// 15 of the job's 20 minutes build; the push and the GHCR check get the rest.
		expect(build.env.HOBO_CI_WORKER_BUILD_BUDGET_SEC).toBe("900");
		expect(publisher.jobs["runner-image"]["timeout-minutes"]).toBe(20);
		// The deps build waits, so it pulls the image instead of racing build.sh.
		expect(publisher.jobs.publish.needs).toEqual(["route", "runner-image"]);
		expect(publisher.jobs.publish.if).toMatch(
			/^!cancelled\(\)\s*&&\s*needs\.route\.result == 'success'\s*&&\s*needs\.runner-image\.result != 'cancelled'\s*&&/u,
		);
		expect(build.run).toContain("HOBO_CI_SKIP_GHCR_PULL=1");
		expect(named("Fail unless GHCR now has it").run).toContain("ghcr=true");
	});

	it("does not make either gate wait for the deps image", () => {
		expect(mainGate.needs).toEqual([
			"route",
			"ci-runner-image",
			"agent-plugin-provenance",
		]);
		expect(prPlan.needs).toEqual(["route"]);
		expect(prValidation.needs).toEqual([
			"route",
			"ci-runner-image",
			"pr_gate_plan",
		]);
		expect(prGate.needs).toEqual([
			"route",
			"pr_gate_plan",
			"pr_gate_validation",
			"workspace_tests",
			"pr_affected",
			"scripts-tests",
			"state-machine-verification",
			"merge-group-smoke",
		]);
		expect(workspaceTests.needs).toEqual([
			"route",
			"ci-runner-image",
			"pr_gate_plan",
		]);
		expect(prAffected.needs).toEqual([
			"route",
			"ci-runner-image",
			"pr_gate_plan",
		]);
		expect(mainGate.needs).not.toContain("ci-deps-image");
		expect(prPlan.needs).not.toContain("ci-deps-image");
		expect(prValidation.needs).not.toContain("ci-deps-image");
		expect(prGate.needs).not.toContain("ci-deps-image");
		// The deps job is not routed: it builds in the box's Docker context and
		// starts from route so it can overlap runner image materialize (#1872).
		expect(depsJob.needs).toEqual(["route"]);
	});

	it("resolves base, scope, and shards before validation so shards overlap the S0 gate", () => {
		expect(prPlan.outputs).toEqual({
			merge_base: "${{ steps.merge-group-base.outputs.base }}",
			merge_tree: "${{ steps.merge-group-base.outputs.tree }}",
			merge_tests: "${{ steps.merge-group-base.outputs.tests }}",
			merge_scope: "${{ steps.merge-group-base.outputs.scope }}",
			pr_base: "${{ steps.scm-base.outputs.base }}",
			scripts_needed: "${{ steps.scripts-scope.outputs.needed }}",
			scripts_shards: "${{ steps.scripts-scope.outputs.shards }}",
			shards: "${{ steps.shard-plan.outputs.shards }}",
			state_machine_shards: "${{ steps.state-machine-scope.outputs.shards }}",
			state_machine_skills: "${{ steps.state-machine-scope.outputs.skills }}",
			state_machines: "${{ steps.state-machine-scope.outputs.needed }}",
		});
		for (const name of [
			"Resolve the merge group base and gate scope",
			"Plan workspace test shards",
		])
			expect(prPlan.steps.find((step) => step.name === name).run).toContain(
				"node --experimental-strip-types",
			);
		expect(
			prPlan.steps.find((step) => step.name === "Resolve Turbo SCM base").run,
		).toContain("git merge-base");
		expect(
			prValidation.steps.find((step) => step.name === "Relevant checks only")
				.env.BASE,
		).toBe("${{ needs.pr_gate_plan.outputs.pr_base }}");
		const s0 = prValidation.steps.find((step) => step.name === "S0 gate set");
		expect(s0.env.SCOPE).toBe("${{ needs.pr_gate_plan.outputs.merge_scope }}");
		expect(s0.env.BASE).toBe("${{ needs.pr_gate_plan.outputs.merge_base }}");
		expect(workspaceTests.strategy.matrix.shard).toBe(
			"${{ fromJSON(needs.pr_gate_plan.outputs.shards || '[0, 1, 2, 3, 4, 5, 6, 7]') }}",
		);
		expect(workspaceTests.if).toContain(
			"needs.pr_gate_plan.result == 'success'",
		);
		expect(workspaceTests.if).not.toContain("pr_gate_validation");
		expect(prAffected.if).toContain("needs.pr_gate_plan.result == 'success'");
	});
});

describe("exact deps layer matches", () => {
	it("skips install on a matching deps layer in every test job", () => {
		for (const job of [prValidation, workspaceTests, prAffected, mainGate]) {
			const payload = job.steps.find((step) => step.name === "Link deps layer");
			const report = job.steps.find(
				(step) => step.name === "Check deps layer match",
			);
			const links = job.steps.find(
				(step) => step.name === "Verify deps layer sibling links",
			);
			const install = job.steps.find(
				(step) => step.name === "Install dependencies",
			);
			expect(payload.run).toBe(
				"node --experimental-strip-types scripts/ci/deps-layer.mts link",
			);
			expect(report.id).toBe("deps-layer");
			expect(report.run).toBe(
				"node --experimental-strip-types scripts/ci/deps-layer.mts check",
			);
			expect(links.if).toBe("steps.deps-layer.outputs.match == 'true'");
			expect(links.run).toBe(
				"node --import tsx scripts/dev/ensure-ts-autocode-links.mts",
			);
			expect(install.if).toContain("steps.deps-layer.outputs.match != 'true'");
			expect(install.run).toBe(
				"node --experimental-strip-types --no-warnings scripts/ci/pnpm-install.mts --frozen-lockfile --config.confirmModulesPurge=false",
			);
		}
	});

	it("keeps the daily scheduled Main gate as the install verifier", () => {
		expect(workflow.on.schedule).toEqual([{ cron: "17 3 * * *" }]);
		const install = mainGate.steps.find(
			(step) => step.name === "Install dependencies",
		);
		expect(install.if).toContain("github.event_name == 'schedule'");
	});
});
