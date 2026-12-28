import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { AccountSchema, OfferSchema } from "./ci.ts";
import { labelJobOf } from "./.current/packages/internal/providers/ci/gh-actions/src/label-job.ts";
import { RelayCacheInflightSchema as Inflight } from "./.current/packages/internal/providers/ci/gh-actions/src/_generated/relay_cache_pb.ts";
import {
	observeLabelJob,
	observedUse,
} from "./.current/packages/internal/providers/ci/gh-actions/src/relay-cache/placement-ledger.ts";

// Only the completed GitHub job is authoritative. The reservation and price are a private test ledger.
export function reconcile(run: any, jobs: any[]) {
	const payload = jobs.filter((job) => job.name === "native-payload");
	assert.equal(payload.length, 1);
	const job = payload[0];
	assert.equal(job.status, "completed");
	assert.equal(job.conclusion, "success");
	assert.deepEqual(job.labels, ["jog"]);
	assert.equal(job.run_attempt, 1);
	assert.equal(job.run_id, run.id);
	assert.equal(job.head_sha, run.head_sha);
	assert(Number.isSafeInteger(job.id) && job.id > 0 && job.runner_id > 0);
	assert.match(job.runner_name, /^jog-[a-zA-Z0-9-]+$/);
	for (const name of [
		"Claim payload",
		"Run measured action",
		"Check cleanup and settle",
	]) {
		assert.deepEqual(
			job.steps
				.filter((step: any) => step.name === name)
				.map((step: any) => step.conclusion),
			["success"],
		);
	}
	const connection = {
		accountId: "ledger-fixture",
		repositoryId: run.repository.id,
		bridgeWorkflow: "",
		dispatcherActorId: 0,
	};
	const complete = labelJobOf(connection, run, job);
	assert(
		complete?.publicRepository && complete.startedAt && complete.completedAt,
	);
	const minutes = Math.ceil(
		(Date.parse(complete.completedAt) - Date.parse(complete.startedAt)) / 60000,
	);
	assert(minutes > 0);
	const offer = create(OfferSchema, {
		id: "jog-fixture",
		provider: "jog",
		providerAccountId: "original",
		runsOn: "jog",
		backend: "gh-actions",
		priceMicrosPerMinute: 1000,
		enabled: true,
		concurrency: 1,
		budgetMicros: 1000000,
		observedAt: job.created_at,
		validUntil: new Date(Date.parse(job.completed_at) + 60000).toISOString(),
		sourceUrl: "https://example.test/fixture",
		bridgeAcknowledged: true,
	});
	const account = create(AccountSchema, {
		id: connection.accountId,
		budgetMicros: 1000000,
		startupMinutes: 5,
		maxRuntimeMinutes: 3,
		offers: [offer],
	});
	const running = labelJobOf(connection, run, {
		...job,
		status: "in_progress",
		completed_at: null,
	});
	assert(running && running.jobKey === complete.jobKey);
	for (const delayed of [false, true]) {
		let record = create(Inflight, {
			accountId: connection.accountId,
			holdsKnown: true,
		});
		assert(observeLabelJob(record, account, running, job.started_at));
		assert.equal(record.labelHolds.length, 1);
		if (delayed) {
			delete record.labelHolds[0].priceMicrosPerMinute;
			const other = create(OfferSchema, {
				...offer,
				providerAccountId: "different",
			});
			assert(
				observeLabelJob(
					record,
					{ ...account, offers: [other] },
					complete,
					job.completed_at,
				),
			);
			record = fromBinary(Inflight, toBinary(Inflight, record));
			assert.equal(record.settledLabelJobs.length, 0);
			assert.equal(record.usage.length, 0);
			assert.equal(
				observedUse(record, { nowMs: Date.parse(job.completed_at) })[0]?.state,
				"uncertain",
			);
			assert(!observeLabelJob(record, account, running, job.completed_at));
		}
		assert(observeLabelJob(record, account, complete, job.completed_at));
		record = fromBinary(Inflight, toBinary(Inflight, record));
		assert(!observeLabelJob(record, account, complete, job.completed_at));
		assert(!observeLabelJob(record, account, running, job.completed_at));
		assert.deepEqual(record.settledLabelJobs, [complete.jobKey]);
		assert.equal(record.labelHolds.length, 0);
		assert.equal(record.usage.length, 1);
		assert.equal(record.usage[0].billedMinutes, minutes);
		assert.equal(record.usage[0].paidMicros, minutes * 1000);
		assert.equal(record.usage[0].providerAccountId, "original");
		console.log(
			"HOBO_LEDGER_REPLAY " +
				JSON.stringify({
					runId: run.id,
					jobId: job.id,
					runnerId: job.runner_id,
					minutes,
					held: record.labelHolds.length,
					receipts: record.settledLabelJobs.length,
					charges: record.usage.length,
					delayed,
					fixturePricing: true,
					hostedSettlement: false,
				}),
		);
	}
}
