import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { relayIf, relayRunsOn } from "../checks/lint-actions.ts";
import { evaluateExpression } from "../ci/attested-jobs.mts";
import { loadLanes } from "../ci/ci-lanes.mts";

type Step = { readonly name?: string; readonly uses?: string };

const root = join(import.meta.dirname, "..", "..");
const { parse } = await import(
	createRequire(import.meta.url).resolve("yaml", {
		paths: [join(root, "packages/internal/providers/ci/gh-actions")],
	})
);
const workflow = parse(
	readFileSync(
		join(root, "scripts/test/fixtures/legacy-hobo-fabric.yml"),
		"utf8",
	),
);
const publisher = parse(
	readFileSync(join(root, ".github/workflows/ci-deps-publish.yml"), "utf8"),
);
const laneBucket = parse(
	readFileSync(join(root, ".github/workflows/lane-bucket.yml"), "utf8"),
);
const laneDir = join(root, "scripts/ci/lanes");
const lanes = loadLanes(laneDir);
const depsLane = lanes.find((lane) => lane.id === "ci-deps-image");
const depsScript = readFileSync(join(laneDir, "ci-deps-image.sh"), "utf8");
const depsLayerAction = parse(
	readFileSync(join(root, ".github/actions/deps-layer/action.yml"), "utf8"),
);
const bucket = laneBucket.jobs.lane;
const bucketRelay = laneBucket.jobs["relay-lane"];
const route = workflow.jobs.route;
const lanesJob = workflow.jobs.lanes;
const privilegedLanesJob = workflow.jobs["lanes-privileged"];
const prGate = workflow.jobs["pr-gate"];
const mainGate = workflow.jobs["main-gate"];
const mainPlan = workflow.jobs["main-gate-plan"];
const mainPlanRelay = workflow.jobs["relay-main-gate-plan"];

function publisherInputs(
	conclusion: string,
	event = "workflow_run",
	trigger = { event: "push", repository: "Hobo-Labs/HoBo" },
) {
	return (path: string) => {
		switch (path) {
			case "github.repository":
				return "Hobo-Labs/HoBo";
			case "github.event_name":
				return event;
			case "github.event.workflow_run.conclusion":
				return conclusion;
			case "github.event.workflow_run.event":
				return trigger.event;
			case "github.event.workflow_run.head_repository.full_name":
				return trigger.repository;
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
	trigger?: { event: string; repository: string },
) {
	return evaluateExpression(
		expression,
		publisherInputs(conclusion, event, trigger),
	);
}

function expectOnlyMainPushes(expression: string) {
	for (const trigger of [
		{ event: "pull_request", repository: "attacker/HoBo" },
		{ event: "pull_request", repository: "Hobo-Labs/HoBo" },
		{ event: "push", repository: "attacker/HoBo" },
		{ event: "merge_group", repository: "Hobo-Labs/HoBo" },
	])
		for (const conclusion of ["success", "failure"])
			expect(
				publisherCondition(expression, conclusion, "workflow_run", trigger),
			).toBe(false);
}

function publisherGroup(group: string, conclusion: string) {
	return group.replace(/\$\{\{(.*?)\}\}/gu, (_match, expression: string) =>
		String(evaluateExpression(expression.trim(), publisherInputs(conclusion))),
	);
}

describe("CI deps image push scope", () => {
	it("runs from manual verification and stays a step of the plan job on every main run", () => {
		expect(depsLane?.events).toEqual(["workflow_dispatch"]);
		expect(depsLane?.needs.docker).toBe(true);
		expect(mainPlan.if).toBe(relayIf("relay-main-gate-plan"));
		expect(mainPlanRelay.if).toContain(
			"(github.event_name == 'push' && github.ref == 'refs/heads/main') ||",
		);
		expect(mainPlanRelay.if).toContain("github.event_name == 'schedule'");
		expect(mainPlanRelay.if).toContain(
			"github.event_name == 'workflow_dispatch'",
		);
		expect(mainPlanRelay.if).not.toContain("github.event.commits");
		expect(mainPlanRelay.if).not.toContain("merge_group");
		const names = mainPlan.steps.map((step: Step) => step.name);
		expect(names).toContain("Compute deps key");
		expect(names).toContain("Promote verified deps image");
		expect(JSON.stringify(mainPlan)).not.toContain("build-deps.sh");
	});

	it("skips resolution, promotion and building when the local label already matches", () => {
		const current = depsScript.indexOf(
			"docker image inspect hobo-ci-deps:local",
		);
		const key = depsScript.indexOf("scripts/ci/deps-key.mts");
		expect(key).toBeGreaterThan(-1);
		expect(current).toBeGreaterThan(key);
		expect(depsScript).toContain("hobo.ci.deps-key");
		const matched = depsScript.indexOf('if [ "$actual" = "$key" ]; then');
		expect(matched).toBeGreaterThan(current);
		expect(depsScript.indexOf("exit 0", matched)).toBeLessThan(
			depsScript.indexOf('candidate="hobo-ci-deps:${key}"'),
		);
		expect(depsScript.indexOf('candidate="hobo-ci-deps:${key}"')).toBeLessThan(
			depsScript.indexOf("build-deps.sh --no-promote"),
		);
		const planNames = mainPlan.steps.map((step: Step) => step.name);
		expect(planNames.indexOf("Check current local deps image")).toBe(
			planNames.indexOf("Compute deps key") + 1,
		);
		for (const name of [
			"Login to GHCR for read-only cache",
			"Resolve local or GHCR deps image",
			"Verify deps image under job mount",
			"Promote verified deps image",
		]) {
			const step = mainPlan.steps.find(
				(candidate: Step) => candidate.name === name,
			);
			expect(step.if).toContain("steps.deps-current.outputs.current != 'true'");
		}
	});

	it("keeps all registry writes out of HoBo CI", () => {
		expect(depsLane?.privileged?.permissions).toEqual({
			contents: "read",
			packages: "read",
		});
		expect(lanesJob.permissions).toEqual({
			contents: "read",
			packages: "read",
		});
		expect(depsScript).not.toContain("docker push");
		expect(depsScript).not.toContain("--cache-to");
	});

	it("logs in to GHCR read-only before an image lane runs", () => {
		const names = bucket.steps.map((step: Step) => step.name);
		const login = bucket.steps.find(
			(step: Step) => step.name === "Log in to GHCR for image lanes",
		);
		expect(login.if).toBe("inputs.docker");
		expect(bucket.env.GHCR_TOKEN).toBe("${{ github.token }}");
		expect(login.run).toContain("docker login ghcr.io");
		expect(login.run).toContain("--password-stdin");
		expect(names.indexOf("Log in to GHCR for image lanes")).toBeLessThan(
			names.indexOf("Run lanes"),
		);
		expect(depsScript).not.toContain("docker login");
	});

	it("publishes separately from relayed PR validation", () => {
		expect(publisher.on.workflow_run).toEqual({
			workflows: ["HoBo CI Fabric"],
			types: ["completed"],
			branches: ["main"],
		});
		expect(publisher.on.workflow_dispatch).toBeNull();
		const job = publisher.jobs.publish;
		const jobRelay = publisher.jobs["relay-publish"];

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

		expect(bucket["runs-on"]).toBe(relayRunsOn("relay-lane"));
		expect(lanesJob.if).toContain("needs.route.result == 'success'");
		expect(job["runs-on"]).toBe(relayRunsOn("relay-publish"));
		expect(job.if).toBe(relayIf("relay-publish"));
		expect(jobRelay.with).toBeUndefined();
		expect(mainPlan["runs-on"]).toBe(relayRunsOn("relay-main-gate-plan"));
		expect(JSON.stringify(mainPlan.steps)).toContain(
			'\\"${HOBO_CI_PNPM_STORE_MOUNTED:-}\\" != \\"1\\"',
		);
		expect(job.permissions).toEqual({ contents: "read", packages: "write" });
		expect(publisherCondition(jobRelay.if, "success")).toBe(true);
		expect(publisherCondition(jobRelay.if, "failure")).toBe(true);
		expect(publisherCondition(jobRelay.if, "cancelled")).toBe(false);
		expect(publisherCondition(jobRelay.if, "", "workflow_dispatch")).toBe(true);
		expectOnlyMainPushes(jobRelay.if);
		expect(jobRelay.if).toContain(
			'contains(fromJSON(\'["success","failure"]\'), github.event.workflow_run.conclusion)',
		);
		expect(jobRelay.if).not.toContain('cancelled"');
		expect(job.steps[0].with.ref).toContain(
			"github.event.workflow_run.head_sha",
		);
		expect(job.steps[0].with["persist-credentials"]).toBe(false);
		expect(job.steps[1].run).toBe(
			"bash packages/internal/providers/ci/gh-actions/deploy/ci-runner/deps/publish-deps.sh",
		);
	});

	it("routes the PR deps image through RelayRunner without promoting it", () => {
		expect(bucketRelay.with).toBeUndefined();
		for (const caller of [lanesJob, privilegedLanesJob])
			expect(caller.with).not.toHaveProperty("relay-github");
		expect(depsScript).toContain("build-deps.sh --no-promote");
		expect(depsScript).not.toContain("docker push");
	});

	it("publishes the worker image after a finished main run when GHCR lacks it", () => {
		const job = publisher.jobs["runner-image"];
		const jobRelay = publisher.jobs["relay-runner-image"];
		expect(publisherCondition(jobRelay.if, "success")).toBe(true);
		expect(publisherCondition(jobRelay.if, "failure")).toBe(true);
		expect(publisherCondition(jobRelay.if, "cancelled")).toBe(false);
		expect(publisherCondition(jobRelay.if, "", "workflow_dispatch")).toBe(true);
		expectOnlyMainPushes(jobRelay.if);
		expect(jobRelay.if).toContain(
			'contains(fromJSON(\'["success","failure"]\'), github.event.workflow_run.conclusion)',
		);
		expect(jobRelay.if).not.toContain('cancelled"');
		expect(job.if).toBe(relayIf("relay-runner-image"));
		expect(job.concurrency["cancel-in-progress"]).toBe(false);
		expect(job["runs-on"]).toBe(relayRunsOn("relay-runner-image"));
		expect(jobRelay.with).toBeUndefined();
		expect(job.permissions).toEqual({ contents: "read", packages: "write" });
		expect(job.steps[0].with.ref).toContain(
			"github.event.workflow_run.head_sha",
		);
		expect(job.steps[0].with["persist-credentials"]).toBe(false);
		const named = (name: string) =>
			job.steps.find((step: Step) => step.name === name);
		expect(named("Ask GHCR for this commit's worker image").run).toBe(
			"node --no-warnings scripts/ci/ensure-ci-worker-image.mts --published-status",
		);
		const build = named(
			"Build the worker image from this commit and publish it",
		);
		expect(build.if).toBe("steps.status.outputs.ghcr != 'true'");

		expect(build.run).toContain('docker image rm -f "$tag"');
		expect(build.run.indexOf("docker image rm -f")).toBeLessThan(
			build.run.indexOf("ensure-ci-worker-image.mts"),
		);
		expect(build.run).toContain("Worker image tag still present");

		expect(build.env.HOBO_CI_WORKER_BUILD_BUDGET_SEC).toBe("900");
		expect(publisher.jobs["runner-image"]["timeout-minutes"]).toBe(20);

		expect(publisher.jobs.publish.needs).toEqual([
			"relay-publish",
			"runner-image",
		]);
		expect(publisher.jobs["relay-publish"].needs).toEqual(["runner-image"]);
		expect(publisher.jobs["relay-publish"].if).toMatch(
			/^!cancelled\(\) && needs\.runner-image\.result != 'cancelled' &&/u,
		);
		expect(build.run).toContain("HOBO_CI_SKIP_GHCR_PULL=1");
		expect(named("Fail unless GHCR now has it").run).toContain("ghcr=true");
	});

	it("does not make either gate wait for the deps image", () => {
		expect(mainGate.needs).toEqual([
			"relay-main-gate",
			"route",
			"ci-runner-image",
			"agent-plugin-provenance",
		]);
		expect(prGate.needs).toEqual([
			"relay-pr-gate",
			"route",
			"lanes",
			"lanes-privileged",
		]);
		expect(lanesJob.needs).toEqual(["route"]);
		expect(privilegedLanesJob.needs).toEqual(["route"]);
		expect(workflow.jobs["ci-deps-image"]).toBeUndefined();
		for (const lane of lanes)
			expect(lane.jobs ?? [], lane.id).not.toContain("ci-deps-image");
	});

	it("resolves the base once in the route job so every lane bucket starts from it", () => {
		expect(route.outputs["ci-base"]).toBe(
			"${{ steps.plan-base.outputs.base }}",
		);
		for (const caller of [lanesJob, privilegedLanesJob])
			expect(caller.with["ci-base"]).toBe("${{ needs.route.outputs.ci-base }}");
		expect(bucket.env.CI_BASE).toBe("${{ inputs.ci-base }}");
	});
});

describe("exact deps layer matches", () => {
	it("skips install on a matching deps layer in every test job", () => {
		expect(
			mainGate.steps.filter(
				(step: Step) => step.uses === "$/.github/actions/deps-layer",
			),
		).toHaveLength(1);
		for (const steps of [bucket.steps, depsLayerAction.runs.steps]) {
			const payload = steps.find(
				(step: Step) => step.name === "Link deps layer",
			);
			const report = steps.find(
				(step: Step) => step.name === "Check deps layer match",
			);
			const links = steps.find(
				(step: Step) => step.name === "Verify deps layer sibling links",
			);
			const install = steps.find(
				(step: Step) => step.name === "Install dependencies",
			);
			expect(payload.run).toBe(
				"node --experimental-strip-types scripts/ci/deps-layer.mts link",
			);
			expect(report.id).toBe("deps-layer");
			expect(report.run).toBe(
				"node --experimental-strip-types scripts/ci/deps-layer.mts check",
			);
			expect(links.if).toContain("steps.deps-layer.outputs.match == 'true'");
			expect(links.run).toBe("node scripts/dev/ensure-ts-autocode-links.mts");
			expect(install.if).toContain("steps.deps-layer.outputs.match != 'true'");
			expect(install.run).toBe(
				"node --experimental-strip-types --no-warnings scripts/ci/pnpm-install.mts --frozen-lockfile --config.confirmModulesPurge=false",
			);
		}
	});

	it("keeps the daily scheduled Main gate as the install verifier", () => {
		expect(workflow.on.schedule).toEqual([{ cron: "17 3 * * *" }]);
		const depsLayer = mainGate.steps.find(
			(step: Step) => step.uses === "$/.github/actions/deps-layer",
		);
		expect(depsLayer.with["force-install"]).toBe(
			"${{ github.event_name == 'schedule' }}",
		);
	});
});
