import fs from "node:fs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
const proof = JSON.parse(fs.readFileSync("receipt.json", "utf8"));
const source = fs.readFileSync(".hobo/probe.yml", "utf8");
const config = JSON.parse(fs.readFileSync(".hobo/ci.json", "utf8"));
const sha = "18517bbdc7c310464ecc07085c783d37685faa9b";
const computed = createHash("sha256")
	.update(JSON.stringify([source, config, sha]))
	.digest("hex");
const entry = (lines, tag) => {
	const match = lines.filter((l) => l.includes(" " + tag + " {"));
	assert.equal(match.length, 1);
	return JSON.parse(match[0].slice(match[0].indexOf("{")));
};
function validate({
	repository,
	workflow_run: r,
	jobs,
	jog,
	plan,
	receipt,
	admission,
}) {
	assert.equal(repository.full_name, "Tyler-R-Kendrick/HoBo-1");
	assert.equal(repository.id, 1470849809);
	assert.equal(repository.private, false);
	assert.equal(r.id, 52179138268);
	assert.equal(r.head_sha, sha);
	assert.equal(r.run_attempt, 1);
	assert.equal(r.status, "completed");
	assert.equal(r.conclusion, "success");
	assert.equal(r.event, "push");
	assert.deepEqual(jobs.map((j) => j.name).sort(), [
		"deadline",
		"native-payload",
		"plan",
	]);
	for (const j of jobs) {
		assert.equal(j.conclusion, "success");
		assert.equal(j.status, "completed");
		assert.equal(j.head_sha, sha);
		assert.equal(j.run_id, r.id);
		assert.equal(j.run_attempt, r.run_attempt);
	}
	const j = jobs.find((j) => j.name === "native-payload");
	const p = entry(plan, "HOBO_PLAN"),
		c = entry(receipt, "HOBO_CLAIM"),
		s = entry(receipt, "HOBO_SETTLEMENT");
	assert.deepEqual(p.requirements.labels, config.machine.requirements.labels);
	assert.equal(
		p.manifest,
		JSON.parse(fs.readFileSync("request.json")).manifest,
	);
	assert.equal(r.head_branch, "codex/hobo-jog-main-e304e5c");
	assert.equal(r.path, ".github/workflows/discover.yml");
	assert.deepEqual(
		p.unknown,
		JSON.parse(fs.readFileSync("request.json")).missing,
	);
	assert.equal(p.source, "hobo");
	assert.equal(p.provider, "jog");
	assert.equal(admission.length, 3);
	for (const row of admission) {
		const actual = entry([row], "HOBO_ADMISSION");
		assert.deepEqual(actual.chosen, {
			provider: p.provider,
			runner: p.label,
			platform: "linux-x64",
		});
		assert.deepEqual(actual.capacity, {
			vcpus: 2,
			memoryGb: 8,
			arch: "x64",
			os: "linux",
		});
		assert.equal(actual.hostedClassKnown, false);
		for (const flag of ["revokedDenied", "otherRepoDenied", "oversizeDenied"])
			assert.equal(actual[flag], true);
	}
	assert.deepEqual(j.labels, [p.label]);
	assert.equal(p.label, "jog");
	assert.equal(p.admission, "unknown");
	assert.equal(p.pipelineDigest, computed);
	assert.equal(c.pipelineDigest, computed);
	assert.equal(c.runner, j.runner_name);
	assert.match(c.runner, /^jog-/);
	assert.equal(c.jobId, 161352281914);
	assert.equal(c.runnerId, 5918);
	assert.equal(c.state, "start-authorized");
	assert.equal(c.held, 1);
	for (const record of [c, s]) {
		assert.equal(record.jobId, j.id);
		assert.equal(record.runnerId, j.runner_id);
		assert.equal(record.claimId, "claim-" + repository.id + "-" + r.id + "-1");
	}
	assert.equal(s.state, "completed");
	assert.equal(s.scope, "payload");
	assert.equal(s.cleanup, true);
	assert.equal(s.held, 0);
	assert.equal(s.replayedRelease, false);
	assert.equal(s.providerBillingConfirmed, false);
	for (const step of [
		"Claim payload",
		"Run measured action",
		"Check cleanup and settle",
		"Complete job",
	])
		assert.equal(
			j.steps.filter((t) => t.name === step && t.conclusion === "success")
				.length,
			1,
		);
	assert.equal(jobs[0].id, 161352144242);
	assert.equal(jobs[1].id, 161352281955);
	for (const [k, name] of [
		"Resolve hobo source to a native machine",
		"Bound provider wait and verify the terminal job",
	].entries()) {
		assert.equal(jobs[k].steps.length, 1);
		assert.equal(jobs[k].steps[0].name, name);
		assert.equal(jobs[k].steps[0].conclusion, "success");
	}
	assert.equal(
		j.steps.filter(
			(t) =>
				t.name.startsWith("Post Run actions/checkout") &&
				t.conclusion === "success",
		).length,
		3,
	);
	const idx = (marker) => receipt.findIndex((l) => l.includes(marker));
	const order = [
		idx("HOBO_CLAIM"),
		idx("sha=" + sha + " runner=" + c.runner + " cpus=2"),
		idx("HOBO_SETTLEMENT"),
		idx("Ledger closed and scratch removed"),
		idx("Cleaning up orphan processes"),
	];
	assert(order.every((v, i) => v >= 0 && (!i || order[i - 1] < v)));
	assert(receipt[order[1]].endsWith("manifest=" + p.manifest));
	assert.equal(jog.id, 161352755403);
	assert.equal(jog.conclusion, "neutral");
	assert.equal(jog.app.slug, "jog-personal");
	assert.equal(jog.app.id, 5255169);
	assert.equal(jog.head_sha, sha);
	assert.equal(jog.status, "completed");
	const elapsed =
		(Date.parse(j.completed_at) - Date.parse(j.started_at)) / 1000;
	const queued = (Date.parse(j.started_at) - Date.parse(j.created_at)) / 1000;
	assert.equal(elapsed, 15);
	assert.equal(queued, 7);
	const memory = Number(receipt[order[1]].match(/ bytes=(\d+) /)?.[1]);
	assert(
		Number.isSafeInteger(memory) &&
			memory >= Number(p.requirements.labels.memoryGb) * 1e9,
	);
	assert(
		jog.summary.includes("native-payload") &&
			jog.summary.includes("(queued " + queued + "s, ran " + elapsed + "s)"),
	);
}
validate(proof);
const mutations = [
	(p) => p.admission.pop(),
	(p) => (p.admission[0] = p.admission[0].replace("revokedDenied", "bogus")),
	(p) => (p.admission[1] = p.admission[1].replace("oversizeDenied", "bogus")),
	(p) => (p.admission[2] = p.admission[2].replace("otherRepoDenied", "bogus")),
	(p) => (p.jog.app.id = 0),
	(p) => (p.receipt[2] = p.receipt[2].replace(/bytes=\d+/, "bytes=0")),
	(p) => (p.jobs[1].steps = []),
	(p) =>
		(p.receipt[3] = p.receipt[3].replace('"cleanup":true', '"cleanup":false')),
	(p) => (p.jog.id = 1),
	(p) => (p.workflow_run.head_branch = "wrong"),
	(p) => (p.plan[0] = p.plan[0].replace('"vcpus":"2"', '"vcpus":"8"')),
	(p) => (p.plan[0] = p.plan[0].replace("sha256:", "bad:")),
	(p) => (p.jobs[2].runner_id = 0),
	(p) =>
		(p.jobs[2].steps = p.jobs[2].steps.filter(
			(s) => s.name !== "Check cleanup and settle",
		)),
	(p) => (p.jog.head_sha = "stale"),
	(p) => (p.jog.summary = "1 job queued"),
	(p) => (p.workflow_run.run_attempt = 2),
	(p) => (p.jobs[0].conclusion = "failure"),
	(p) => p.receipt.splice(3, 1),
	(p) => (p.receipt[3] = p.receipt[3].replace('"held":0', '"held":1')),
	(p) =>
		(p.receipt[3] = p.receipt[3].replace(
			'"replayedRelease":false',
			'"replayedRelease":true',
		)),
	(p) => p.receipt.push(p.receipt[3]),
	(p) => p.receipt.reverse(),
	(p) => (p.plan[0] = p.plan[0].replace(computed, "bad")),
];
for (const mutate of mutations) {
	const p = structuredClone(proof);
	mutate(p);
	assert.throws(() => validate(p));
}
console.log(
	"Receipt matched the source, machine, Jog check, claim and release.",
);
console.log("Rejected", mutations.length, "altered receipts.");
