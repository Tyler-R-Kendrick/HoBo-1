import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
const read = (name) => readFileSync(new URL(name, import.meta.url), "utf8");
const source = read(".hobo/probe.yml"),
	policy = JSON.parse(read("request.json")),
	config = JSON.parse(read(".hobo/ci.json"));
const receipt = JSON.parse(read("receipt.json"));
const verify = (r) => {
	assert.equal(r.repository, policy.repository);
	assert.equal(r.id, 1470849809);
	assert.equal(r.private, false);
	assert.equal(r.actor, 145080887);
	assert.equal(r.run, 52206759306);
	assert.equal(r.attempt, 1);
	assert.equal(r.commit, "c08f8fedd2e3df91303b31091064e91d8cabbe6b");
	assert.equal(r.sdk, "d8d2071c592244b41ee3292eaa1d914c41e7e07f");
	const jobs = new Map(r.jobs.map((j) => [j.name, j]));
	assert.equal(r.jobs.length, 4);
	for (const name of ["plan", "native-payload", "deadline", "ledger"])
		assert.equal(jobs.get(name).conclusion, "success");
	const job = jobs.get("native-payload");
	assert.equal(job.id, 161441092595);
	assert(Date.parse(jobs.get("plan").end) <= Date.parse(job.start));
	assert(Date.parse(job.end) <= Date.parse(jobs.get("ledger").start));
	assert.deepEqual(job.labels, ["jog"]);
	const { plan, admission, claim, measurement, settlement } = r;
	assert.equal(admission.chosen.runner, plan.label);
	assert.equal(plan.source, "hobo");
	assert.equal(plan.provider, "jog");
	assert.equal(plan.label, "jog");
	assert.equal(plan.request.HOBO_PROVIDER, "");
	assert.equal(plan.request.HOBO_UNKNOWN, "skip");
	assert.equal(plan.request.HOBO_VCPUS, String(policy.machine.vcpus));
	assert.equal(plan.request.HOBO_MEMORY_GB, String(policy.machine.memoryGb));
	assert.deepEqual(
		plan.requirements.labels,
		config.machine.requirements.labels,
	);
	assert.equal(plan.manifest, policy.manifest);
	for (const key of ["revokedDenied", "otherRepoDenied", "oversizeDenied"])
		assert.equal(admission[key], true);
	const digest = createHash("sha256")
		.update(JSON.stringify([source, config, r.commit]))
		.digest("hex");
	assert.equal(plan.pipelineDigest, digest);
	assert.equal(claim.pipelineDigest, digest);
	assert.equal(claim.claimId, "claim-" + r.id + "-" + r.run + "-1");
	assert.equal(claim.claimId, settlement.claimId);
	assert.equal(claim.jobId, job.id);
	assert.equal(settlement.jobId, job.id);
	assert.equal(claim.runner, r.runner);
	assert.equal(measurement.runner, r.runner);
	assert.match(r.runner, /^jog-[a-z0-9-]+$/);
	assert(
		r.runnerId > 0 &&
			r.runnerId === claim.runnerId &&
			r.runnerId === settlement.runnerId,
	);
	assert.equal(measurement.sha, r.commit);
	assert.equal(measurement.manifest, policy.manifest);
	assert(
		measurement.cpus >= policy.machine.vcpus &&
			measurement.bytes >= 1e9 * policy.machine.memoryGb,
	);
	assert.deepEqual(
		[
			claim.state,
			claim.held,
			settlement.state,
			settlement.scope,
			settlement.held,
		],
		["start-authorized", 1, "completed", "payload", 0],
	);
	assert.deepEqual(
		[
			settlement.cleanup,
			r.removed,
			settlement.replayedRelease,
			settlement.providerBillingConfirmed,
		],
		[true, true, false, false],
	);
	assert.deepEqual(
		r.replays.map((x) => x.delayed),
		[false, true],
	);
	const minutes = Math.ceil(
		(Date.parse(job.end) - Date.parse(job.start)) / 60000,
	);
	assert(minutes > 0);
	for (const x of r.replays) {
		assert.deepEqual(
			[x.runId, x.jobId, x.runnerId, x.minutes],
			[r.run, job.id, r.runnerId, minutes],
		);
		assert.deepEqual(
			[x.held, x.charges, x.receipts, x.fixturePricing, x.hostedSettlement],
			[0, 1, 1, true, false],
		);
	}
};
verify(receipt);
const cases = [
	"private",
	"commit",
	"sdk",
	"run",
	"attempt",
	"actor",
	"jobs.1.conclusion",
	"jobs.1.labels.0",
	"runner",
	"runnerId",
	"plan.source",
	"plan.request.HOBO_PROVIDER",
	"plan.request.HOBO_VCPUS",
	"admission.revokedDenied",
	"admission.oversizeDenied",
	"claim.claimId",
	"claim.held",
	"claim.pipelineDigest",
	"measurement.bytes",
	"measurement.cpus",
	"settlement.jobId",
	"settlement.cleanup",
	"settlement.held",
	"settlement.replayedRelease",
	"settlement.providerBillingConfirmed",
	"removed",
	"replays.0.receipts",
	"replays.0.charges",
	"replays.1.delayed",
	"replays.1.hostedSettlement",
	"replays.1.held",
];
for (const path of cases) {
	const bad = structuredClone(receipt);
	const fields = path.split(".");
	const key = fields.pop();
	const obj = fields.reduce((v, k) => v[k], bad);
	obj[key] =
		typeof obj[key] === "boolean"
			? !obj[key]
			: typeof obj[key] === "number"
				? -1
				: "changed";
	assert.throws(() => verify(bad), { name: "AssertionError" }, path);
}
console.log(
	"Jog " +
		receipt.run +
		" verified. Rejected " +
		cases.length +
		" altered records.",
);
