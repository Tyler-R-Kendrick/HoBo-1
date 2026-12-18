import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import fc from "fast-check";
import { JOB_MATCHERS, pickJob, type QueuedJob } from "../ci/pool-routing.mts";
import { NOW, SEED } from "./support/routing-regressions.ts";

it("HOB-23: a job name with quotes, pipes and regex characters never makes the matcher match nothing (the unescaped jq test() in local-runner.sh)", () => {
	const dir = mkdtempSync(join(tmpdir(), "hobo-r19-"));
	try {
		fc.assert(
			fc.property(
				fc
					.string({ minLength: 1, maxLength: 24 })
					.filter(
						(name) =>
							!JOB_MATCHERS.local.excludeNames.some((fragment) =>
								name.toLowerCase().includes(fragment.toLowerCase()),
							),
					),
				fc.integer({ min: 45, max: 31 * 60 }),
				(name, age) => {
					const job: QueuedJob = {
						id: 1,
						name,
						labels: ["ubuntu-24.04"],
						createdAtMs: NOW - age * 1000,
					};
					assert.equal(pickJob([job], JOB_MATCHERS.local, NOW)?.id, 1);
				},
			),
			{ seed: SEED + 19, numRuns: 200 },
		);
		const jobs = Array.from({ length: 148 }, (_, index) =>
			JSON.stringify({
				id: index + 1,
				name: `job "${index}" | emulator? (a|b)`.replace("emulator", "unit"),
				labels: ["ubuntu-24.04"],
				created_at: new Date(NOW - 31 * 60 * 1000).toISOString(),
				event: "pull_request",
			}),
		);
		const file = join(dir, "jobs.ndjson");
		writeFileSync(file, `${jobs.join("\n")}\n`);
		const out = execFileSync(
			"bash",
			[
				"-c",
				`node scripts/ci/pick-job.mts pick --matcher local --now-ms ${NOW} < "$1"`,
				"bash",
				file,
			],
			{ encoding: "utf8" },
		);
		assert.notEqual(out.trim(), "", "148 queued jobs and the pick was empty");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
