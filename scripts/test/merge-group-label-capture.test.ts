import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	bindingExitCode,
	githubHostedOnly,
	MISBOUND_EXIT_CODE,
	runnerBinding,
} from "../../.github/actions/ci-runner-preflight/runner-binding.mts";
import { gateRelayRunsOn, relayRunsOn } from "../checks/lint-actions.ts";
import {
	boxCaptures,
	type Capture,
	mergeGroupJobLabels,
	type Scenario,
	triggersOn,
} from "../ci/label-capture.mts";
import { JOB_MATCHERS } from "../ci/pool-routing.mts";

const ROOT = join(import.meta.dirname, "../..");
const WORKFLOWS = join(ROOT, ".github/workflows");
const MODEL = join(
	ROOT,
	".agents/skills/verify-ci-pool-routing/models/LabelCapture.cfg",
);

function modelSet(name: string): Set<string> {
	const line = new RegExp(`^\\s*${name} = \\{([^}]*)\\}`, "mu").exec(
		readFileSync(MODEL, "utf8"),
	);
	assert.ok(line, name);
	return new Set(
		[...(line[1] ?? "").matchAll(/"([^"]+)"/gu)].map((m) => m[1] ?? ""),
	);
}

function eventLabels(event: string): Set<string> {
	return new Set(
		[...currentWorkflows()]
			.filter(([, text]) => triggersOn(text, event))
			.flatMap(([name, text]) =>
				mergeGroupJobLabels(name, text, scenario(event)).flatMap(
					({ labels }) => labels,
				),
			),
	);
}

function scenario(event: string): Scenario {
	return {
		github: {
			"github.event_name": event,
			"github.ref":
				event === "merge_group"
					? "refs/heads/gh-readonly-queue/main/pr-1-0000000000000000000000000000000000000000"
					: "refs/pull/1/merge",
			"github.repository": "Hobo-Labs/HoBo",
			"github.head_ref": "",
			"github.base_ref": event === "merge_group" ? "" : "main",
		},
		labels: [""],
		jobResults: ["success", "failure", "skipped"],
		opaque: ["", "true", "false"],
	};
}

function currentWorkflows(): Map<string, string> {
	return new Map(
		readdirSync(WORKFLOWS)
			.filter((name) => name.endsWith(".yml"))
			.map((name) => [name, readFileSync(join(WORKFLOWS, name), "utf8")]),
	);
}

async function misbound(capture: Capture): Promise<boolean> {
	const page = JSON.stringify({
		jobs: [
			{
				name: capture.name,
				status: "in_progress",
				runner_name: capture.runner,
				labels: capture.labels,
			},
		],
	});
	const binding = await runnerBinding(
		{
			RUNNER_ENVIRONMENT: "self-hosted",
			RUNNER_NAME: capture.runner,
			GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
			GITHUB_RUN_ID: "47748965841",
			GITHUB_RUN_ATTEMPT: "1",
			GITHUB_TOKEN: "",
		},
		async () => ({ status: 200, body: page }),
	);
	return bindingExitCode(binding) === MISBOUND_EXIT_CODE;
}

async function rejectedCaptures(
	workflows: ReadonlyMap<string, string>,
	event: string,
): Promise<Capture[]> {
	const queued = [...workflows]
		.filter(([, text]) => triggersOn(text, event))
		.flatMap(([name, text]) =>
			mergeGroupJobLabels(name, text, scenario(event)),
		);
	const captures = Object.values(JOB_MATCHERS).flatMap((matcher) =>
		boxCaptures(queued, matcher),
	);
	const rejected: Capture[] = [];
	for (const capture of captures)
		if (await misbound(capture)) rejected.push(capture);
	return rejected;
}

function beforeTheFix(
	workflows: ReadonlyMap<string, string>,
): Map<string, string> {
	return new Map(
		[...workflows].map(([name, text]) => [
			name,
			text.replace(
				/\$\{\{ needs\.relay-[\w-]+\.outputs\.runner(?: \|\| 'ubuntu-latest')? \}\}/gu,
				"ubuntu-24.04",
			),
		]),
	);
}

describe("merge-group label capture, emulated", () => {
	it("keeps merge-group validation on RelayRunner and recovery on independent runners", () => {
		const fixed = [...currentWorkflows()]
			.filter(([, text]) => triggersOn(text, "merge_group"))
			.flatMap(([name, text]) =>
				mergeGroupJobLabels(name, text, scenario("merge_group")),
			)
			.filter(({ job }) => job.runsOn.length > 0)
			.flatMap(({ job }) => {
				const relay = `relay-${job.id}`;
				const runsOn = job.runsOn.join(",");
				if (job.workflow === "hobo-ci.yml") {
					if (
						[
							"validation-probe",
							"required-checks",
							"direct-probe",
							"validate-retry",
						].includes(job.id)
					) {
						assert.equal(runsOn, "ubuntu-latest");
						return [];
					}
					if (job.id === "validate-direct") {
						assert.equal(
							runsOn,
							"${{ needs.validation-probe.outputs.runner }}",
						);
						return [];
					}
				}
				return runsOn === relayRunsOn(relay) ||
					runsOn === gateRelayRunsOn(relay)
					? []
					: [`${job.workflow}:${job.id} on ${runsOn}`];
			});
		assert.deepEqual(fixed, []);
	});

	it("no merge-group job can reach a runner a pool registers with a GitHub-hosted label", async () => {
		const rejected = await rejectedCaptures(currentWorkflows(), "merge_group");
		assert.deepEqual(
			rejected.map(
				(capture) =>
					`${capture.workflow}:${capture.job} on ${capture.labels.join(",")}`,
			),
			[],
		);
	});

	it("reproduces the 2026-12-07 outage on the workflows before the fix", async () => {
		const legacyFabric = readFileSync(
			join(import.meta.dirname, "fixtures/legacy-hobo-fabric.yml"),
			"utf8",
		);
		const rejected = await rejectedCaptures(
			beforeTheFix(new Map([["hobo-ci.yml", legacyFabric]])),
			"merge_group",
		);
		const names = new Set(rejected.map((capture) => capture.name));
		for (const observed of [
			"Route runners",
			"CI runner image (mise oci)",
			"PR impact gate",
		])
			assert.ok(
				names.has(observed),
				`${observed} not captured: ${[...names].join(", ")}`,
			);
		assert.ok(
			rejected.every(
				(capture) =>
					capture.runner.startsWith("hobo-local-") ||
					capture.labels.includes("ubuntu-24.04"),
			),
		);
	});

	it("keeps the LabelCapture model's constants equal to the code", () => {
		const capture = modelSet("CaptureLabels");
		const hosted = modelSet("HostedImages");
		const selfHosted = modelSet("SelfHostedLabels");
		assert.deepEqual(
			[...capture].sort(),
			[
				...new Set(
					Object.values(JOB_MATCHERS).flatMap((matcher) => matcher.labelsAny),
				),
			].sort(),
		);
		for (const label of hosted) assert.ok(githubHostedOnly([label]), label);
		for (const label of selfHosted)
			assert.ok(!githubHostedOnly([label]), label);
		for (const [event, constant] of [
			["merge_group", "MergeGroupRequests"],
			["pull_request", "PullRequestRequests"],
		] as const) {
			const modelled = modelSet(constant);
			const missing = [...eventLabels(event)].filter(
				(label) => !modelled.has(label),
			);
			assert.deepEqual(missing, [], `${event} labels absent from ${constant}`);
			for (const label of modelled)
				assert.ok(hosted.has(label) || selfHosted.has(label), label);
		}
	});
});
