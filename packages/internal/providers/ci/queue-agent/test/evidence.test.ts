import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	collectPullEvidence,
	collectWorkflowEvidence,
	createEvidenceScheduler,
	type EvidenceRead,
	githubEvidenceRead,
} from "../src/relay.js";

const target = { repository: "acme/app", installationId: 24 };
const ref = { repo: { full_name: target.repository }, sha: "a".repeat(40) };
const pull = {
	number: 3,
	base: ref,
	head: { ...ref, sha: "b".repeat(40) },
	state: "open" as const,
	draft: false,
	merged: false,
	changed_files: 1,
	updated_at: "2026-01-01T00:00:00Z",
};
const file = {
	filename: "src/service.ts",
	status: "modified" as const,
	additions: 1,
	deletions: 1,
	patch: "@@ -4,2 +4,2 @@\n context\n-old\n+new",
};
const signal = new AbortController().signal;
const fixture: EvidenceRead = async (_, path) =>
	path.includes("/files?") ? [file] : path.includes("pulls?") ? [pull] : pull;

describe("read-only pull evidence", () => {
	it("restricts the installation transport to GET on the connected repository", async () => {
		const calls: unknown[] = [];
		const read = githubEvidenceRead({
			request: async (...args) => {
				calls.push(args);
				return Response.json(pull);
			},
		});
		const path = "/repos/acme/app/pulls/3";
		expect(await read(target, path, signal)).toEqual(pull);
		for (const invalid of [
			"/repos/acme/other/pulls/3",
			`${path}/../../actions`,
			`${path}/reviews`,
		])
			await expect(read(target, invalid, signal)).rejects.toThrow("route");
		expect(calls).toEqual([[24, path, "GET", undefined, undefined, signal]]);
	});
	it("pins both revisions and captures added lines with rename and deletion paths", async () => {
		const data = await collectPullEvidence(
			async (_, path) =>
				path.includes("/files?")
					? [
							{ ...file, status: "renamed", previous_filename: "old.ts" },
							{
								...file,
								status: "removed",
								filename: "gone.ts",
								additions: 0,
								patch: "@@ -1 +0,0 @@\n-old",
							},
						]
					: { ...pull, changed_files: 2 },
			target,
			3,
			signal,
		);
		expect(data).toMatchObject({
			paths: ["gone.ts", "old.ts", "src/service.ts"],
			review: {
				baseSha: ref.sha,
				headSha: pull.head.sha,
				complete: true,
				files: [
					{ path: file.filename, lines: [{ line: 5, text: "new" }] },
					{ path: "gone.ts", lines: [] },
				],
			},
		});
	});
	it.each([
		{ patch: "@@ -2 +2 @@\n+new" },
		{ patch: undefined },
		{ filename: ".env.test" },
		{ patch: file.patch.replace("new", "secret=canary") },
	])("declines incomplete or sensitive patches", async (override) => {
		const evidence = await collectPullEvidence(
			async (_, path) =>
				path.includes("/files?") ? [{ ...file, ...override }] : pull,
			target,
			3,
			signal,
		);
		expect(evidence?.review).toMatchObject({ complete: false, files: [] });
		expect(JSON.stringify(evidence)).not.toContain("canary");
	});
	it.each([
		{ state: "closed" },
		{ draft: true },
		{ head: { ...ref, repo: null } },
		{ changed_files: 101 },
	])("never reads files for ineligible changes", async (override) => {
		const calls: string[] = [];
		const data = await collectPullEvidence(
			async (_, path) => {
				calls.push(path);
				return { ...pull, ...override };
			},
			target,
			3,
			signal,
		);
		expect(calls).toEqual(["/repos/acme/app/pulls/3"]);
		expect(data?.review.complete).toBe(false);
	});
	it("drops snapshots when the head changed between page reads", async () => {
		let reads = 0;
		const data = await collectPullEvidence(
			async (_, path) => {
				if (path.includes("/files?")) return [file];
				return reads++ ? { ...pull, head: ref } : pull;
			},
			target,
			3,
			signal,
		);
		expect(data).toBeUndefined();
	});
	it("requests bounded pages and rejects repeated filenames", async () => {
		const paths: string[] = [];
		const data = await collectPullEvidence(
			async (_, path) => {
				paths.push(path);
				return path.includes("/files?")
					? Array(50).fill(file)
					: { ...pull, changed_files: 100 };
			},
			target,
			3,
			signal,
		);
		expect(paths[2]).toBe("/repos/acme/app/pulls/3/files?per_page=50&page=2");
		expect(data?.review.complete).toBe(false);
	});
});

describe("isolated evidence schedules", () => {
	it("suppresses self-events and retries, rechecks changed heads and isolates a failed role", async () => {
		let now = 10;
		let head = pull.head;
		const reviewed: string[] = [];
		const failed: string[] = [];
		const schedule = { enabled: () => true, intervalMs: 10000 };
		const scheduler = createEvidenceScheduler({
			read: async (connection, path, sig) =>
				path.endsWith("/3")
					? { ...pull, head }
					: fixture(connection, path, sig),
			events: {
				ownActorId: 3,
				verify: (_, signature) => signature === "valid",
			},
			now: () => now,
			schedules: {
				review: {
					...schedule,
					run: async (evidence) => {
						reviewed.push(evidence.review.headSha);
					},
				},
				analytics: {
					...schedule,
					run: async () => {
						throw new Error("canary");
					},
				},
				issues: {
					...schedule,
					enabled: () => false,
					run: async () => {
						throw new Error("disabled");
					},
				},
			},
			onFailure: (role) => failed.push(role),
		});
		const payload = (sender: number) =>
			Buffer.from(
				JSON.stringify({
					sender: { id: sender },
					installation: { id: 24 },
					repository: ref.repo,
					pull_request: { number: 3 },
				}),
			);
		await scheduler.pass(target);
		expect(scheduler.receive("pull_request", payload(1), "bad")).toBe(false);
		expect(scheduler.receive("pull_request", payload(3), "valid")).toBe(false);
		expect(scheduler.receive("pull_request", payload(1), "valid")).toBe(true);
		expect(scheduler.receive("pull_request", payload(1), "valid")).toBe(false);
		await scheduler.pass(target);
		head = { ...ref, sha: "c".repeat(40) };
		now += 10001;
		await scheduler.pass(target);
		scheduler.close();
		now += 10001;
		await scheduler.pass(target);
		expect(reviewed).toEqual([pull.head.sha, head.sha]);
		expect(failed).toEqual(["analytics", "analytics"]);
	});
	it("aborts a blocked read on shutdown", async () => {
		let captured: AbortSignal | undefined;
		const scheduler = createEvidenceScheduler({
			read: async (_, __, sig) => {
				captured = sig;
				return new Promise((resolve) =>
					sig.addEventListener("abort", () => resolve([])),
				);
			},
			schedules: {
				review: { enabled: () => true, intervalMs: 20000, run: async () => {} },
			},
		});
		const pass = scheduler.pass(target);
		scheduler.close();
		await pass;
		expect(captured?.aborted).toBe(true);
	});
});

it("resumes signed deliveries and retains review receipts across restart", async () => {
	const dir = mkdtempSync(join(tmpdir(), "hobo-scheduler-"));
	const calls: number[] = [];
	let time = 1;
	const start = () =>
		createEvidenceScheduler({
			read: async (connection, path, sig) =>
				path.includes("pulls?") ? [] : fixture(connection, path, sig),
			journalPath: join(dir, "evidence.sqlite"),
			events: { ownActorId: 7, verify: () => true },
			now: () => time,
			schedules: {
				review: {
					intervalMs: 10000,
					enabled: () => true,
					run: async (evidence) => {
						calls.push(evidence.review.number);
					},
				},
			},
		});
	const payload = (id: number) =>
		Buffer.from(
			JSON.stringify({
				sender: { id },
				installation: { id: 24 },
				repository: ref.repo,
				pull_request: { number: 3 },
			}),
		);
	let scheduler = start();
	try {
		expect(scheduler.receive("pull_request", payload(2), "verified")).toBe(
			true,
		);
		scheduler.close();
		scheduler = start();
		await scheduler.pass(target);
		expect(calls).toEqual([3]);
		scheduler.close();
		scheduler = start();
		time += 10001;
		expect(scheduler.receive("pull_request", payload(2), "verified")).toBe(
			false,
		);
		expect(scheduler.receive("pull_request", payload(4), "verified")).toBe(
			true,
		);
		await scheduler.pass(target);
		expect(calls).toEqual([3]);
	} finally {
		scheduler.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("pins workflow attempts and retains links without job output or runner names", async () => {
	const evidence = await collectPullEvidence(fixture, target, 3, signal);
	if (!evidence) throw new Error("missing fixture");
	const head_sha = pull.head.sha;
	const run = {
		id: 17,
		workflow_id: 33,
		path: ".github/workflows/ci.yml",
		run_attempt: 2,
		head_sha,
		repository: ref.repo,
		head_repository: ref.repo,
		status: "completed",
		conclusion: "success",
	};
	const job = {
		id: 36,
		run_id: 17,
		run_attempt: 2,
		head_sha,
		status: "completed",
		conclusion: "success",
		name: "canary",
		created_at: "2026-01-01T01:00:00Z",
		started_at: "2026-01-01T01:00:02Z",
		completed_at: "2026-01-01T01:00:08Z",
	};
	const api = {
		request: async (_: number, path: string) =>
			Response.json(
				path.includes("/jobs?")
					? { total_count: 1, jobs: [job] }
					: { total_count: 1, workflow_runs: [run] },
			),
	};
	const result = await collectWorkflowEvidence(api, evidence, signal);
	expect(result).toMatchObject({
		complete: true,
		runs: [
			{
				attempt: 2,
				jobs: [
					{
						queueMs: 2000,
						durationMs: 6000,
						log: "https://github.com/acme/app/actions/runs/17/job/36",
					},
				],
			},
		],
	});
	expect(JSON.stringify(result)).not.toContain("canary");
	job.completed_at = "2026-01-01T00:59:59Z";
	expect(await collectWorkflowEvidence(api, evidence, signal)).toBeUndefined();
	job.conclusion = "skipped";
	const skipped = await collectWorkflowEvidence(api, evidence, signal);
	expect(skipped?.runs[0]?.jobs[0]).toMatchObject({
		id: 36,
		conclusion: "skipped",
		startedMs: null,
		queueMs: null,
		durationMs: null,
	});
	job.status = "in_progress";
	expect(await collectWorkflowEvidence(api, evidence, signal)).toBeUndefined();
	job.status = "completed";
	job.run_attempt = 1;
	expect(await collectWorkflowEvidence(api, evidence, signal)).toBeUndefined();
});

it("rechecks nested job hints and catches missed closure after restart without replaying review", async () => {
	const dir = mkdtempSync(join(tmpdir(), "hobo-history-"));
	let time = 1;
	let head = pull.head;
	let closed = false;
	const observed: string[] = [];
	const reviews: string[] = [];
	const grant = { intervalMs: 10000, enabled: () => true };
	const start = () =>
		createEvidenceScheduler({
			journalPath: join(dir, "journal.sqlite"),
			now: () => time,
			events: { ownActorId: 7, verify: () => true },
			read: async (connection, path, sig) =>
				path.includes("pulls?")
					? []
					: path.endsWith("/3")
						? { ...pull, head, state: closed ? "closed" : "open" }
						: fixture(connection, path, sig),
			schedules: {
				review: {
					...grant,
					run: async (e) => {
						reviews.push(e.review.headSha);
					},
				},
				stewardship: {
					...grant,
					run: async (e) => {
						observed.push(e.state);
					},
				},
			},
		});
	const notify = (id: number) =>
		scheduler.receive(
			"workflow_run",
			Buffer.from(
				JSON.stringify({
					sender: { id },
					installation: { id: 24 },
					repository: ref.repo,
					workflow_run: { pull_requests: [{ number: 3 }] },
				}),
			),
			"verified",
		);
	let scheduler = start();
	try {
		expect(notify(1)).toBe(true);
		await scheduler.pass(target);
		head = { ...ref, sha: "c".repeat(40) };
		expect(notify(2)).toBe(true);
		await scheduler.pass(target);
		scheduler.close();
		closed = true;
		scheduler = start();
		time += 10001;
		await scheduler.pass(target);
		time += 10001;
		await scheduler.pass(target);
		expect(observed).toEqual(["open", "open", "closed"]);
		expect(reviews).toEqual([pull.head.sha, head.sha]);
	} finally {
		scheduler.close();
		rmSync(dir, { force: true, recursive: true });
	}
});
