import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const workflow = parse(
	readFileSync(
		new URL(
			"../../../../../../scripts/test/fixtures/legacy-hobo-fabric.yml",
			import.meta.url,
		),
		"utf8",
	),
);
const imageJob = workflow.jobs["ci-runner-image"];
const imageRelay = workflow.jobs["relay-ci-runner-image"];
const mainGate = workflow.jobs["main-gate"];
const mainGateRelay = workflow.jobs["relay-main-gate"];
const mainFinish = workflow.jobs.main_gate_finish;
const mainPlan = workflow.jobs["main-gate-plan"];
const imageInputPrefixes = [
	"mise.toml",
	"mise.lock",
	"packages/internal/providers/ci/gh-actions/deploy/ci-runner/",
	"scripts/lib/ci-runner-contract.mts",
	"scripts/ci/runner-preflight.mts",
	"scripts/test/ci-runner-image-contract.test.ts",
];

describe("Main full gate image dependency", () => {
	it("keeps the push condition and Detect regex on the same image-input paths", () => {
		const containsPaths = [
			...imageRelay.if.matchAll(/contains\(format\(.*?\), '"([^']+)'\)/gu),
		].map((match) => match[1]);
		expect(containsPaths).toEqual(imageInputPrefixes);

		const detect = imageJob.steps.find(
			(step) => step.name === "Detect runner image inputs changed",
		);
		const pattern = detect.run.match(/if grep -qE \\\n\s+'([^']+)'/u)?.[1];
		expect(pattern).toBe(
			"^(mise\\.(toml|lock)|packages/internal/providers/ci/gh-actions/deploy/ci-runner/|scripts/(lib/ci-runner-contract\\.mts|ci/runner-preflight\\.mts|test/ci-runner-image-contract\\.test\\.ts))",
		);
		const detectRegex = new RegExp(pattern);
		for (const path of imageInputPrefixes) {
			expect(detectRegex.test(path), path).toBe(true);
		}

		const payload =
			"format('{0}{1}{2}', toJSON(github.event.commits.*.added), toJSON(github.event.commits.*.modified), toJSON(github.event.commits.*.removed))";
		expect(imageRelay.if.split(payload)).toHaveLength(
			imageInputPrefixes.length + 1,
		);
		expect(imageRelay.if).toContain("github.event_name != 'merge_group'");
		expect(imageRelay.if).toContain("github.event_name != 'push'");
		expect(imageRelay.if).toContain("github.event.commits[0] == null");
		expect(imageRelay.if).toContain("github.event.forced == true");
	});

	it("builds when neither the box nor GHCR has the image", () => {
		// --materialize-only exits 2 on a miss; the build steps run only if
		// that does not fail the job.
		const materialize = imageJob.steps.find(
			(step) => step.id === "materialize",
		);
		expect(materialize["continue-on-error"]).toBe(true);
		const build = imageJob.steps.find(
			(step) => step.id === "ci_runner_image_build",
		);
		expect(build.if).toContain("steps.materialize.outcome != 'success'");
	});

	it("covers every ciRunnerImageVersion input", () => {
		const versionInputs = [
			"mise.lock",
			"mise.toml",
			"packages/internal/providers/ci/gh-actions/deploy/ci-runner/system-packages.txt",
			"packages/internal/providers/ci/gh-actions/deploy/ci-runner/base/Dockerfile",
			"packages/internal/providers/ci/gh-actions/deploy/ci-runner/build.sh",
		];
		for (const input of versionInputs) {
			expect(
				imageInputPrefixes.some((prefix) => input.startsWith(prefix)),
				input,
			).toBe(true);
		}
	});

	it("runs full-history secret scans in the plan job, never the gate, finish or image job", () => {
		const mainNames = mainGate.steps.map((step) => step.name);
		const finishNames = mainFinish.steps.map((step) => step.name);
		const planNames = mainPlan.steps.map((step) => step.name);
		const imageNames = imageJob.steps.map((step) => step.name);
		const checkout = "Checkout (sparse S0, full history)";
		const wait = "Secret scan (full history)";
		const checkoutIndex = mainGate.steps.findIndex(
			(step) =>
				step.name === checkout &&
				step.uses === "$/.github/actions/hobo-checkout",
		);
		const preflightIndex = mainGate.steps.findIndex(
			(step) => step.uses === "$/.github/actions/ci-runner-preflight",
		);
		expect(checkoutIndex).toBeGreaterThanOrEqual(0);
		expect(preflightIndex).toBe(checkoutIndex + 1);
		expect(mainNames).not.toContain(wait);
		expect(mainNames).not.toContain("Workspace tests");
		// Main full gate is skipped when the merge queue passed the tree, and
		// finish runs no repository code, so the scan is a step of the one job
		// every main run has (finding 154).
		expect(finishNames).not.toContain(wait);
		expect(planNames).toContain(wait);
		const waitStep = mainPlan.steps.find((step) => step.name === wait);
		expect(waitStep?.run).toContain("betterleaks-main-scan.mts --background");
		expect(waitStep?.run).toContain("betterleaks-main-scan.mts --wait");
		expect(waitStep?.if).toBeUndefined();
		expect(mainPlan.steps.at(-1)).toBe(waitStep);
		expect(imageNames).not.toContain(wait);
		expect(imageJob.steps[0].with["fetch-depth"]).toBe(2);
	});

	it("still builds the image before main-gate when image inputs change", () => {
		expect(mainGateRelay.needs).toEqual([
			"route",
			"ci-runner-image",
			"agent-plugin-provenance",
		]);
		expect(mainGateRelay.if).toContain("!cancelled()");
		expect(mainGate.needs).toEqual([
			"relay-main-gate",
			"route",
			"ci-runner-image",
			"agent-plugin-provenance",
		]);
	});
});
