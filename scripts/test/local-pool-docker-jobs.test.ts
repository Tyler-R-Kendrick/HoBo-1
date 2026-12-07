import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { LANE_BUCKET_FILE, relayRunsOn } from "../checks/lint-actions.ts";
import { LANE_DIR, loadLanes, relayRequest } from "../ci/ci-lanes.mts";
import { JOB_MATCHERS, jobEligible } from "../ci/pool-routing.mts";

const ROOT = join(import.meta.dirname, "../..");
const WORKFLOWS = join(ROOT, ".github/workflows");
const NEEDS_DOCKER =
	/\bdocker (?:login|pull|push|build|buildx|image|manifest|run|tag|info|load|save)\b|docker\.sock|docker\/(?:setup-buildx|login|build-push)-action|ensure-ci-worker-image\.mts|testcontainers/iu;
const LOCAL_ACTION = /\.github\/actions\/([\w-]+)/gu;
const SHELL_SCRIPT =
	/(?:^|[\s"'])((?:scripts|packages|\.github)\/[\w./-]+\.sh)\b/gmu;

const DOCKER_OPTIONAL = {
	"hobo-ci.yml#main-gate-plan":
		"its Docker steps run only when HOBO_CI_PNPM_STORE_MOUNTED=1, which only the isolated-worker daemon sets",
	"lanes#dev-cold-loop-gate":
		"without the worker image it isolates the network with sudo unshare --net instead of docker run",
} satisfies Readonly<Record<string, string>>;

const DOCKER_GUARDED_ACTIONS = {
	"ci-runner-preflight":
		"prunes images only when /var/run/docker.sock exists, so it passes on a Docker-less runner",
} satisfies Readonly<Record<string, string>>;

type WorkflowJob = Readonly<{
	workflow: string;
	id: string;
	name: string;
	runsOn: string;
	body: string;
	mintsToken: boolean;
	relayImage?: string | undefined;
}>;

function workflowGrantsToken(text: string): boolean {
	if (/^permissions: write-all\b/mu.test(text)) return true;
	const permissions = /^permissions:\n((?: {2}.+\n)+)/mu.exec(text)?.[1] ?? "";
	return /^ {2}(?:attestations|id-token): write\b/mu.test(permissions);
}

function jobsOf(workflow: string, text: string): WorkflowJob[] {
	const jobs = text.split(/^jobs:\n/mu)[1] ?? "";
	const inherited = workflowGrantsToken(text);
	return jobs
		.split(/^(?= {2}[\w-]+:\n)/mu)
		.map((block) => {
			const id = /^ {2}([\w-]+):\n/u.exec(block)?.[1] ?? "";
			const name = /^ {4}name: (.+)$/mu.exec(block)?.[1]?.trim() ?? id;
			const inline = /^ {4}runs-on: (.+)$/mu.exec(block)?.[1]?.trim();
			const listed = /^ {4}runs-on:\n((?: {6}- .+\n)+)/mu
				.exec(block)?.[1]
				?.split("\n")
				.map((line) => line.replace(/^ {6}- /u, "").trim())
				.filter((line) => line !== "")
				.join(", ");
			const ownPermissions = /^ {4}permissions:/mu.test(block);
			const mintsToken =
				/^ {6}(?:attestations|id-token): write\b/mu.test(block) ||
				/^ {4}permissions: write-all\b/mu.test(block) ||
				(inherited && !ownPermissions);
			return {
				workflow,
				id,
				name,
				runsOn: inline ?? listed ?? "",
				body: block,
				mintsToken,
			};
		})
		.filter((job) => job.id !== "");
}

function relayOf(job: WorkflowJob): string | undefined {
	const relay = /^\$\{\{ needs\.(relay-[\w-]+)\.outputs\.runner \}\}$/u.exec(
		job.runsOn,
	)?.[1];
	return relay !== undefined && job.runsOn === relayRunsOn(relay)
		? relay
		: undefined;
}

function hostedRelayImage(relay: WorkflowJob | undefined): string | undefined {
	if (relay === undefined || !/^ {4}uses: relayrunner\//mu.test(relay.body))
		return undefined;
	return /^ {6}github: (ubuntu-[\w.-]+)$/mu.exec(relay.body)?.[1];
}

function expanded(text: string, seen = new Set<string>()): string {
	const parts = [text];
	for (const [, action] of text.matchAll(LOCAL_ACTION)) {
		const key = `action:${action}`;
		if (
			action === undefined ||
			seen.has(key) ||
			Object.hasOwn(DOCKER_GUARDED_ACTIONS, action)
		)
			continue;
		seen.add(key);
		const dir = join(ROOT, ".github/actions", action);
		const file = ["action.yml", "action.yaml"]
			.map((name) => join(dir, name))
			.find((path) => existsSync(path));
		if (file) parts.push(expanded(readFileSync(file, "utf8"), seen));
	}
	for (const [, script] of text.matchAll(SHELL_SCRIPT)) {
		const key = `script:${script}`;
		if (script === undefined || seen.has(key)) continue;
		seen.add(key);
		const path = join(ROOT, script);
		if (existsSync(path))
			parts.push(expanded(readFileSync(path, "utf8"), seen));
	}
	return parts.join("\n");
}

function mayQueueOnHostedLabel(runsOn: string): boolean {
	return runsOn.includes("ubuntu-") || runsOn.includes("outputs.runner");
}

const workflowJobs: readonly WorkflowJob[] = readdirSync(WORKFLOWS)
	.filter((file) => /\.ya?ml$/u.test(file))
	.flatMap((file) => jobsOf(file, readFileSync(join(WORKFLOWS, file), "utf8")));
const laneJob = workflowJobs.find(
	(job) => job.workflow === LANE_BUCKET_FILE && job.id === "lane",
);
assert.ok(laneJob, `${LANE_BUCKET_FILE} runs no lane job`);
const laneJobs = loadLanes(join(ROOT, LANE_DIR)).map((lane): WorkflowJob => {
	const request = relayRequest(lane.needs.docker);
	return {
		workflow: "lanes",
		id: lane.id,
		name: lane.name,
		runsOn: laneJob.runsOn,
		body: `${LANE_DIR}/${lane.id}.sh`,
		mintsToken: false,
		relayImage: "github" in request ? request.github : undefined,
	};
});
const allJobs: readonly WorkflowJob[] = [
	...workflowJobs.filter((job) => job !== laneJob),
	...laneJobs,
];
const dockerJobs = allJobs.filter(
	(job) =>
		mayQueueOnHostedLabel(job.runsOn) && NEEDS_DOCKER.test(expanded(job.body)),
);
const requiredDockerJobs = dockerJobs.filter(
	(job) => !Object.hasOwn(DOCKER_OPTIONAL, `${job.workflow}#${job.id}`),
);

describe("local pool and Docker-dependent jobs", () => {
	it("finds the Docker-dependent jobs that can queue on a relay or hosted runner, through composite actions and scripts", () => {
		const ids = requiredDockerJobs.map((job) => `${job.workflow}#${job.id}`);
		for (const expected of [
			"lanes#ci-deps-image",
			"lanes#ci-runner-image",
			"lanes#fleet-enrollment-strict-store",
			"fleet-enrollment.yml#strict-store",
		])
			assert.ok(ids.includes(expected), `${expected} not detected`);
	});

	it("marks every lane that reaches Docker, so its bucket logs in to GHCR first", () => {
		const lanes = new Map(
			loadLanes(join(ROOT, LANE_DIR)).map((lane) => [lane.id, lane]),
		);
		assert.deepEqual(
			dockerJobs
				.filter((job) => job.workflow === "lanes")
				.filter((job) => lanes.get(job.id)?.needs.docker !== true)
				.map((job) => job.id),
			[],
		);
		assert.match(
			laneJob.body,
			/^ {6}- name: Log in to GHCR for image lanes\n {8}if: inputs\.docker\n/mu,
		);
	});

	it("asks the lane bucket's relay for a GitHub-hosted image whenever a bucket holds a Docker lane", () => {
		assert.equal(relayOf(laneJob), "relay-lane");
		const relay = workflowJobs.find(
			(job) => job.workflow === LANE_BUCKET_FILE && job.id === "relay-lane",
		);
		assert.match(
			relay?.body ?? "",
			/^ {6}github: \$\{\{ inputs\.relay-github \}\}$/mu,
		);
		const callers = workflowJobs.filter((job) =>
			job.body.includes(`uses: ./.github/workflows/${LANE_BUCKET_FILE}`),
		);
		assert.deepEqual(
			callers.map((job) => job.id),
			["lanes", "lanes-privileged"],
		);
		for (const caller of callers)
			assert.match(
				caller.body,
				/^ {6}relay-github: \$\{\{ .*\.relay\.github \|\| '' \}\}$/mu,
			);
		assert.deepEqual(relayRequest(true), { github: "ubuntu-latest" });
		assert.deepEqual(relayRequest(false), { os: "linux" });
	});

	it("names a reason only for jobs that really reach Docker", () => {
		const detected = new Set(
			dockerJobs.map((job) => `${job.workflow}#${job.id}`),
		);
		for (const id of Object.keys(DOCKER_OPTIONAL))
			assert.ok(detected.has(id), `${id} no longer reaches Docker; drop it`);
	});

	it("keeps every guarded composite action guarded", () => {
		for (const action of Object.keys(DOCKER_GUARDED_ACTIONS)) {
			const text = readFileSync(
				join(ROOT, ".github/actions", action, "action.yml"),
				"utf8",
			);
			assert.match(text, /\[ -S \/var\/run\/docker\.sock \]/u);
		}
	});

	it("runs every Docker-dependent job, and every fixed-label job that attests or holds an OIDC token, on a GitHub-hosted relay runner, never the Docker-less local pool", () => {
		const guarded = allJobs.filter(
			(job) =>
				!/^ {4}uses: /mu.test(job.body) &&
				((job.mintsToken && relayOf(job) === undefined) ||
					(NEEDS_DOCKER.test(expanded(job.body)) &&
						!Object.hasOwn(DOCKER_OPTIONAL, `${job.workflow}#${job.id}`))),
		);
		const minting = allJobs
			.filter((job) => job.mintsToken)
			.map((job) => `${job.workflow}#${job.id}`);
		const ids = guarded.map((job) => `${job.workflow}#${job.id}`);
		for (const expected of [
			"release-hobo.yml#release-toolchain-image",
			"ci-deps-publish.yml#publish",
			"lanes#ci-deps-image",
			"fleet-enrollment.yml#strict-store",
		])
			assert.ok(ids.includes(expected), `${expected} not detected`);
		for (const expected of [
			"release-hobo.yml#release-publish",
			"release-hobo.yml#release-attest",
			"release-hobo.yml#release-service-images",
			"release-hobo.yml#release-tag",
			"release-hobo.yml#release-npm",
			"release-pricing.yml#pricing-release-publish",
			"hosting-evidence.yml#observe",
		])
			assert.ok(minting.includes(expected), `${expected} not detected`);
		const boxLabels = new Set<string>(JOB_MATCHERS.local.labelsAny);
		assert.deepEqual(
			guarded
				.filter((job) => {
					if (job.relayImage !== undefined)
						return boxLabels.has(job.relayImage);
					const relay = relayOf(job);
					if (relay === undefined) return true;
					const image = hostedRelayImage(
						allJobs.find(
							(candidate) =>
								candidate.workflow === job.workflow && candidate.id === relay,
						),
					);
					return image === undefined || boxLabels.has(image);
				})
				.map((job) => `${job.workflow}#${job.id}: ${job.runsOn}`),
			[],
		);
	});

	it("reads a job's relay and the hosted image that relay asks for", () => {
		const [relay, job, fixed, osRelay] = jobsOf(
			"w.yml",
			[
				"jobs:",
				"  relay-a:",
				"    permissions: {}",
				"    uses: relayrunner/actions/.github/workflows/relay.yml@0000000000000000000000000000000000000000",
				"    with:",
				"      github: ubuntu-latest",
				"  a:",
				"    needs: [relay-a]",
				`    runs-on: ${relayRunsOn("relay-a")}`,
				"  b:",
				"    runs-on: ubuntu-24.04",
				"  relay-c:",
				"    uses: relayrunner/actions/.github/workflows/relay.yml@0000000000000000000000000000000000000000",
				"    with:",
				"      os: linux",
				"",
			].join("\n"),
		);
		assert.ok(relay && job && fixed && osRelay);
		assert.equal(relayOf(job), "relay-a");
		assert.equal(relayOf(fixed), undefined);
		assert.equal(hostedRelayImage(relay), "ubuntu-latest");
		assert.equal(hostedRelayImage(osRelay), undefined);
		assert.equal(hostedRelayImage(undefined), undefined);
		const [listed] = jobsOf(
			"w.yml",
			"permissions:\n  id-token: write\njobs:\n  a:\n    runs-on:\n      - ubuntu-24.04\n",
		);
		assert.equal(listed?.runsOn, "ubuntu-24.04");
		assert.equal(listed?.mintsToken, true);
		const [writeAll] = jobsOf(
			"w.yml",
			"jobs:\n  a:\n    runs-on: ubuntu-26.04\n    permissions: write-all\n",
		);
		assert.equal(writeAll?.mintsToken, true);
		const [commented] = jobsOf(
			"w.yml",
			"jobs:\n  a:\n    runs-on: ubuntu-26.04\n    permissions:\n      id-token: write # sign\n",
		);
		assert.equal(commented?.mintsToken, true);
	});

	it("leaves ordinary single-label hosted jobs to the local pool", () => {
		assert.equal(
			jobEligible(
				{ id: 1, name: "unit tests", labels: ["ubuntu-24.04"], createdAtMs: 0 },
				JOB_MATCHERS.local,
				Date.now(),
			),
			true,
		);
	});
});
