import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type JobWindow, observeQueue } from "@hobo/ci-agent-core";
import { expect, it, vi } from "vitest";
import {
	createEngineeringSchedules,
	type EngineeringEvidence,
	type EngineeringHost,
	type EngineeringIntent,
} from "../src/engineering.js";
import { createEvidenceJournal } from "../src/evidence-journal.js";
import { createEvidenceScheduler } from "../src/evidence-scheduler.js";
import type { PullTarget } from "../src/publication.js";

const target: PullTarget = {
	installation: 1,
	botId: 2,
	appId: 3,
	authorId: 4,
	policy: "v1",
	repository: "acme/app",
	visibility: "private",
	number: 12,
	baseSha: "b".repeat(40),
	revision: "a".repeat(40),
};
const evidence: EngineeringEvidence = {
	installationId: 1,
	state: "open",
	fork: false,
	paths: ["test.ts"],
	review: {
		repository: target.repository,
		number: 12,
		baseSha: target.baseSha,
		headSha: target.revision,
		complete: true,
		files: [{ path: "test.ts", lines: [{ line: 4, text: "test.skip()" }] }],
	},
};
const finding = {
	path: "test.ts",
	line: 4,
	category: "tests",
	severity: "medium",
	confidence: 90,
	evidence: "test.skip",
	observed: "skipped",
	expected: "tested",
	impact: "missing coverage",
	fix: "enable test",
};
const signal = new AbortController().signal;
function fixture() {
	const intents: EngineeringIntent[] = [];
	const run = vi.fn(async () => ({
		text: JSON.stringify({ findings: [finding] }),
	}));
	const current = vi.fn(async () => target);
	const host: EngineeringHost = {
		target: current,
		propose: async (intent) => {
			intents.push(intent);
		},
		review: { intervalMs: 60000, enabled: () => true, runner: { run } },
	};
	return { host, intents, run, current };
}
it("maps review evidence to one bounded intent with no implied publication capability", async () => {
	const { host, intents, run } = fixture();
	const roles = createEngineeringSchedules(host);
	expect(Object.keys(roles)).toEqual(["review"]);
	await roles.review?.run(evidence, signal);
	expect(run).toHaveBeenCalledOnce();
	expect(intents).toHaveLength(1);
	expect(intents[0]).toMatchObject({
		action: "ci.review",
		number: 12,
		repository: target.repository,
		revision: target.revision,
		line: 4,
	});
});
it("checks the revision again before proposing", async () => {
	const { host, current, intents } = fixture();
	current
		.mockResolvedValueOnce(target)
		.mockResolvedValueOnce({ ...target, revision: "f".repeat(40) });
	await expect(
		createEngineeringSchedules(host).review?.run(evidence, signal),
	).rejects.toThrow("target changed");
	expect(intents).toEqual([]);
});
it("rejects a wrong installation before inference", async () => {
	const { host, run } = fixture();
	await expect(
		createEngineeringSchedules(host).review?.run(
			{ ...evidence, installationId: 2 },
			signal,
		),
	).rejects.toThrow("target changed");
	expect(run).not.toHaveBeenCalled();
});
it("rechecks inference authority after reading prior findings", async () => {
	const { host, run } = fixture();
	let enabled = true;
	const roles = createEngineeringSchedules({
		...host,
		review: {
			enabled: () => enabled,
			intervalMs: 60000,
			runner: { run },
			known: async () => {
				enabled = false;
				return new Set();
			},
		},
	});
	await expect(roles.review?.run(evidence, signal)).rejects.toThrow("revoked");
	expect(run).not.toHaveBeenCalled();
});
it("skips fork, draft and incomplete changes", async () => {
	const { host, run } = fixture();
	const roles = createEngineeringSchedules(host);
	for (const override of [
		{ fork: true },
		{ state: "draft" },
		{ review: { ...evidence.review, complete: false } },
	])
		await roles.review?.run({ ...evidence, ...override }, signal);
	expect(run).not.toHaveBeenCalled();
});

it("derives readiness only from the revision and queue being reviewed", async () => {
	const { host, intents } = fixture();
	const observedAt = "2026-11-06T12:00:00Z";
	const queue = observeQueue({
		repository: target.repository,
		baseRef: "main",
		baseSha: target.baseSha,
		observedAt,
		entries: [
			{
				number: 12,
				headSha: target.revision,
				headRef: "feature",
				enqueuedAt: observedAt,
				baseRef: "main",
				dependsOn: [],
				changedPaths: ["test.ts"],
			},
		],
	});
	const [entry] = queue.entries;
	if (!entry) throw new Error("missing fixture");
	const roles = createEngineeringSchedules({
		...host,
		stewardship: {
			intervalMs: 60000,
			enabled: () => true,
			observe: async () => ({
				queue,
				entry,
				state: "open",
				checks: "failure",
				ejected: false,
				review: "required",
				threads: [],
				scope: {
					workspace: "pkg",
					requiredShared: new Set<string>(),
					generated: new Set<string>(),
					ownership: new Set<string>(),
				},
				reminders: { quiet: false, sent: 0, cooldownMs: 1 },
			}),
		},
	});
	await roles.stewardship?.run(evidence, signal);
	expect(intents).toHaveLength(1);
	expect(intents[0]).toMatchObject({
		action: "ci.readiness",
		number: 12,
		body: expect.stringContaining("repair failing checks"),
	});
});

function batch(startMs: number, durationMs: number): JobWindow {
	return {
		startMs,
		endMs: startMs + 100,
		samples: Array.from({ length: 20 }, (_, i) => ({
			runId: startMs + i + 1,
			attempt: 1,
			startedMs: startMs + i,
			runner: "private",
			route: "internal",
			available: true,
			fallback: false,
			cache: "warm",
			conclusion: "success",
			queueMs: 1,
			durationMs,
			costMicros: null,
		})),
	};
}

it("keeps workflow analytics separate from authorized issue proposals", async () => {
	const { host, intents } = fixture();
	const report = vi.fn(async () => {});
	const scope = {
		...target,
		workflow: "ci.yml",
		job: "check",
		problem: "runtime" as const,
	};
	const schedule = {
		enabled: () => true,
		intervalMs: 60000,
		observe: async () => ({
			scope,
			baseline: batch(0, 10),
			current: batch(100, 35),
			source:
				"on: push\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true",
		}),
	};
	const roles = createEngineeringSchedules({
		...host,
		analytics: { ...schedule, report },
		issues: schedule,
	});
	await roles.analytics?.run(evidence, signal);
	expect(report).toHaveBeenCalledOnce();
	expect(intents).toHaveLength(0);
	await roles.issues?.run(evidence, signal);
	expect(intents).toHaveLength(1);
	expect(intents[0]).toMatchObject({
		action: "ci.issue",
		revision: target.revision,
	});
	scope.installation++;
	await roles.issues?.run(evidence, signal);
	expect(intents).toHaveLength(1);
});

it("retires closed work without requesting inference, writing or resolving a live publication target", async () => {
	const { host, intents, current, run } = fixture();
	const retired = vi.fn(async () => {});
	const schedules = createEngineeringSchedules({
		...host,
		stewardship: {
			intervalMs: 10000,
			enabled: () => true,
			retired,
			observe: async () => {
				throw new Error("unexpected readiness scan");
			},
		},
	});
	const closed = {
		...evidence,
		state: "merged",
		review: { ...evidence.review, complete: false, files: [] },
	};
	await schedules.review?.run(closed, signal);
	await schedules.stewardship?.run(closed, signal);
	expect(retired).toHaveBeenCalledOnce();
	expect(current).not.toHaveBeenCalled();
	expect(run).not.toHaveBeenCalled();
	expect(intents).toHaveLength(0);
});

it("reconciles only verified fixes across restarts and scopes receipts to the installation", async () => {
	const dir = mkdtempSync(join(tmpdir(), "hobo-thread-"));
	const journalPath = join(dir, "scheduler.sqlite");
	let now = 0;
	const { host, intents, run } = fixture();
	const failures: string[] = [];
	const previousHeads: string[] = [];
	let verify = false;
	let wrong = false;
	let stale = false;
	let changed = false;
	const schedules = createEngineeringSchedules({
		...host,
		target: async ({ review, installationId }) => ({
			...target,
			installation: installationId,
			revision: changed ? "0".repeat(40) : review.headSha,
		}),
		review: {
			intervalMs: 10000,
			enabled: () => true,
			runner: { run },
			async verifyFixes({ review, installationId }, previous) {
				previousHeads.push(previous.headSha[0] ?? "");
				changed = stale;
				return verify
					? previous.unresolved.map((id) => ({
							id,
							installationId: wrong ? 99 : installationId,
							repository: review.repository,
							number: review.number,
							previousHead: previous.headSha,
							headSha: review.headSha,
							baseSha: review.baseSha,
						}))
					: [];
			},
		},
	});
	async function pass(char: string, installationId = 1) {
		now += 10001;
		changed = false;
		const repo = { full_name: target.repository };
		const scheduler = createEvidenceScheduler({
			schedules,
			journalPath,
			now: () => now,
			onFailure: (role) => failures.push(role),
			read: async (_, path) =>
				path.includes("pulls?")
					? [{ number: target.number }]
					: path.includes("/files?")
						? [
								{
									filename: finding.path,
									status: "modified",
									additions: 1,
									deletions: 1,
									patch: "@@ -3,2 +3,2 @@\n context\n-old\n+test.skip()",
								},
							]
						: {
								number: target.number,
								base: { repo, sha: target.baseSha },
								head: { repo, sha: char.repeat(40) },
								draft: false,
								state: "open",
								merged: false,
								changed_files: 1,
								updated_at: "2026-01-01T00:00:00Z",
							},
		});
		try {
			await scheduler.pass({ repository: target.repository, installationId });
		} finally {
			scheduler.close();
		}
	}
	const clean = { text: JSON.stringify({ findings: [] }) };
	try {
		await pass("a");
		await pass("a");
		expect(run).toHaveBeenCalledOnce();
		await pass("b");
		expect(intents).toHaveLength(1);
		run.mockResolvedValueOnce(clean);
		await pass("c");
		verify = true;
		wrong = true;
		await pass("d");
		wrong = false;
		stale = true;
		run.mockResolvedValueOnce(clean);
		await pass("d");
		stale = false;
		run.mockResolvedValueOnce({ text: "invalid" });
		await pass("d");
		await pass("e");
		expect(failures).toEqual(["review", "review"]);
		expect(previousHeads).toEqual(["a", "b", "c", "c", "c", "c"]);
		expect(intents).toHaveLength(1);
		run.mockResolvedValueOnce(clean);
		await pass("f");
		await pass("1");
		await pass("1", 2);
		expect(intents).toHaveLength(3);
		expect(previousHeads.at(-1)).toBe("e");
		const bytes = readFileSync(journalPath).toString();
		expect(bytes).not.toContain("test.skip");
		expect(bytes).not.toContain("missing coverage");
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
});

it("expires review receipts and checkpoints on an idle restart without a cleanup write", () => {
	const dir = mkdtempSync(join(tmpdir(), "hobo-idle-"));
	const path = join(dir, "reviews.sqlite");
	const journal = createEvidenceJournal(path);
	const issued = 1000;
	const expiry = issued + 30 * 86400000;
	const { repository, number, baseSha, headSha } = evidence.review;
	const previous = {
		repository,
		number,
		baseSha,
		headSha,
		unresolved: ["a".repeat(64)],
	};
	try {
		try {
			journal.remember("pull", "digest", issued, previous);
		} finally {
			journal.close();
		}
		const reopened = createEvidenceJournal(path);
		try {
			expect(reopened.reviewed("pull", "digest", expiry - 1)).toBe(true);
			expect(
				reopened.checkpoint("pull", repository, number, expiry - 1).previous,
			).toEqual(previous);
			for (const time of [expiry, expiry + 86400000]) {
				expect(reopened.reviewed("pull", "digest", time)).toBe(false);
				expect(reopened.checkpoint("pull", repository, number, time)).toEqual(
					{},
				);
			}
		} finally {
			reopened.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
