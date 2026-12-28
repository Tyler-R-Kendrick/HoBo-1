import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

if (process.argv.length !== 3) throw Error("Expected a built HoBo checkout");
const sdk = pathToFileURL(resolve(process.argv[2], "packages/internal") + "/");
const gh = new URL("providers/ci/gh-actions/dist/", sdk);
const { labelJobOf } = await import(new URL("label-job.js", gh));
const { observeLabelJob } = await import(
	new URL("relay-cache/placement-ledger.js", gh)
);
const { RelayCacheInflightSchema: Inflight } = await import(
	new URL("_generated/relay_cache_pb.js", gh)
);
const { AccountSchema, OfferSchema } = await import(
	new URL("ci/core/dist/index.js", sdk)
);
const { repository, workflow_run, jobs } = JSON.parse(
	readFileSync(new URL("./receipt.json", import.meta.url), "utf8"),
);
const job = jobs.find((j) => j.name === "native-payload");
assert.equal(job.conclusion, "success");
assert.deepEqual(job.labels, ["jog"]);
assert.equal(job.run_id, workflow_run.id);
assert.equal(repository.private, false);
const run = { ...workflow_run, repository };
const connection = { accountId: "simulation", repositoryId: repository.id };
const minute = 60_000;
const start = Date.parse(job.started_at);
const end = Date.parse(job.completed_at);
const minutes = Math.ceil((end - start) / minute);
assert(minutes > 0);
const observation = (status) =>
	labelJobOf(connection, run, {
		...job,
		status,
		started_at: status === "queued" ? null : job.started_at,
		runner_name: status === "queued" ? null : job.runner_name,
		completed_at: status === "completed" ? job.completed_at : null,
	});
const [queued, running, done] = ["queued", "in_progress", "completed"].map(
	observation,
);
assert.equal(queued.jobKey, done.jobKey);
assert.equal(running.jobKey, done.jobKey);
assert(done.publicRepository);
const price = 1000;
const offer = create(OfferSchema, {
	id: "simulated-jog",
	provider: "jog",
	providerAccountId: "test-payer",
	runsOn: "jog",
	enabled: true,
	backend: "gh-actions",
	priceMicrosPerMinute: price,
	budgetMicros: 1_000_000,
	concurrency: 1,
	observedAt: new Date(start - 86400000).toISOString(),
	validUntil: new Date(end + 86400000).toISOString(),
	sourceUrl: "https://example.test/fixture",
	bridgeAcknowledged: true,
});
function check(configured) {
	const account = create(AccountSchema, {
		id: connection.accountId,
		budgetMicros: 1_000_000,
		startupMinutes: 5,
		maxRuntimeMinutes: 3,
		offers: configured ? [offer] : [],
	});
	const history = [queued, running, done];
	let count = 0,
		completed = 0;
	for (let length = 1; length <= 6; length++)
		for (let trace = 0; trace < 3 ** length; trace++) {
			let record = create(Inflight, {
				accountId: account.id,
				holdsKnown: true,
			});
			let closed = false;
			let time = Date.parse(job.created_at) - 1;
			for (let step = 0; step < length; step++) {
				const event = history[Math.floor(trace / 3 ** step) % 3];
				const at =
					event === done
						? job.completed_at
						: event === running
							? job.started_at
							: job.created_at;
				time = Math.max(time + 1, Date.parse(at));
				const accepted = observeLabelJob(
					record,
					account,
					event,
					new Date(time).toISOString(),
				);
				if (closed && configured) assert.equal(accepted, false);
				record = fromBinary(Inflight, toBinary(Inflight, record));
				closed ||= event === done;
				assert.equal(record.labelHolds.length, closed ? 0 : 1);
				assert.equal(record.closedLabelJobs.includes(done.jobKey), closed);
				assert.equal(
					record.settledLabelJobs.length,
					Number(closed && configured),
				);
				assert.equal(record.usage.length, Number(closed && configured));
				if (closed && configured) {
					assert.equal(record.usage[0].billedMinutes, minutes);
					assert.equal(record.usage[0].paidMicros, minutes * price);
					assert.equal(record.usage[0].provider, "jog");
					assert.deepEqual(record.settledLabelJobs, [done.jobKey]);
					assert.equal(record.usage[0].completedAt, job.completed_at);
				}
			}
			count++;
			if (closed) completed++;
		}
	assert.equal(count, 1092);
	assert.equal(completed, 966);
	console.log({
		configured,
		traceCount: count,
		withCompletion: completed,
		sourceJob: job.id,
		simulation: true,
	});
}
check(true);
check(false);
