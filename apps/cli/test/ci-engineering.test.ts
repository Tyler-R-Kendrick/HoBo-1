import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
	type CiEngineeringSchedules,
	prepareCiEngineering,
} from "../src/ci-engineering.js";

const target = { repository: "example/project", installationId: 7 };
const repo = { full_name: target.repository };
const secret = "synthetic-test-webhook-secret-12345678";
const pull = {
	number: 3,
	base: { repo, sha: "a".repeat(40) },
	head: { repo, sha: "b".repeat(40) },
	state: "open",
	draft: false,
	merged: false,
	changed_files: 1,
	updated_at: "2026-01-01T00:00:00Z",
};
const change = {
	filename: "code.ts",
	status: "modified",
	additions: 1,
	deletions: 1,
	patch: "@@ -1 +1 @@\n-before\n+private-source",
};
const role = { intervalMs: 10000, enabled: () => true };
const policy = { authorize: () => true, queueEnabled: () => true };
const fixture = async () => {
	const directory = await mkdtemp(join(tmpdir(), "hobo-evidence-"));
	const report = vi.fn();
	const request = vi.fn(
		async (installation: number, path: string, method?: string) => {
			if (
				installation !== 7 ||
				method !== "GET" ||
				!path.startsWith("/repos/example/project/pulls")
			)
				throw new Error("unapproved route");
			return Response.json(
				path.includes("/files?")
					? [change]
					: path.includes("pulls?")
						? [{ number: 3 }]
						: pull,
			);
		},
	);
	const resources = new Set<Awaited<ReturnType<typeof prepareCiEngineering>>>();
	return {
		report,
		request,
		async open(host: CiEngineeringSchedules) {
			const resource = await prepareCiEngineering({
				...target,
				host,
				github: { request },
				directory,
				webhookSecret: secret,
				report,
			});
			resources.add(resource);
			await resource.activate();
			return resource.evidence;
		},
		async close() {
			for (const item of resources) item.evidence.close();
			await rm(directory, { recursive: true, force: true });
		},
	};
};

it("previews without running the queue or a role, and does not suppress a later live review", async ({
	onTestFinished,
}) => {
	const f = await fixture();
	onTestFinished(f.close);
	const run = vi.fn(async () => {});
	const schedules = { review: { ...role, run } };
	const preview = await f.open({ ...policy, schedules });
	expect(preview.queueEnabled(target)).toBe(false);
	await preview.pass(target);
	expect(run).not.toHaveBeenCalled();
	expect(f.report).toHaveBeenCalledWith(
		JSON.stringify({
			event: "agent.preview",
			role: "review",
			number: 3,
			headSha: pull.head.sha,
		}),
	);
	expect(JSON.stringify(f.report.mock.calls)).not.toContain("private-source");
	preview.close();
	const live = await f.open({ ...policy, mode: "execute", schedules });
	await live.pass(target);
	expect(run).toHaveBeenCalledTimes(1);
	expect(run).toHaveBeenCalledWith(
		expect.objectContaining({ installationId: 7 }),
		expect.any(AbortSignal),
	);
});

it("binds signed event hints and reads to one installation, filters loops and isolates failing roles", async ({
	onTestFinished,
}) => {
	const f = await fixture();
	onTestFinished(f.close);
	let queue = true;
	let enabled = true;
	const review = vi.fn(async () => {
		throw new Error("sensitive");
	});
	const stewardship = vi.fn(async () => {});
	const denied = vi.fn(async () => {});
	const scheduler = await f.open({
		mode: "execute",
		queueEnabled: () => queue,
		authorize: (role) => role !== "issues",
		events: { ownActorId: 22, subscribe: () => {} },
		schedules: {
			review: { ...role, run: review },
			stewardship: { ...role, enabled: () => enabled, run: stewardship },
			analytics: { ...role, enabled: () => false, run: denied },
			issues: { ...role, run: denied },
		},
	});
	const other = { ...target, installationId: 8 };
	expect(scheduler.queueEnabled(other)).toBe(false);
	await scheduler.pass(other);
	expect(f.request).not.toHaveBeenCalled();
	const deliver = (
		id: number,
		installation = 7,
		key = secret,
		repository = repo,
	) => {
		const body = Buffer.from(
			JSON.stringify({
				installation: { id: installation },
				repository,
				sender: { id },
				pull_request: { number: 3 },
			}),
		);
		return scheduler.receive(
			"pull_request",
			body,
			`sha256=${createHmac("sha256", key).update(body).digest("hex")}`,
		);
	};
	expect(deliver(22)).toBe(false);
	expect(deliver(2, 8)).toBe(false);
	expect(deliver(2, 7, "bad")).toBe(false);
	expect(deliver(2, 7, secret, { full_name: "other/project" })).toBe(false);
	expect(deliver(2)).toBe(true);
	expect(deliver(2)).toBe(false);
	await scheduler.pass(target);
	expect(review).toHaveBeenCalledTimes(1);
	expect(stewardship).toHaveBeenCalledTimes(1);
	expect(denied).not.toHaveBeenCalled();
	expect(f.report).toHaveBeenCalledWith(
		JSON.stringify({ event: "agent.schedule_failed", role: "review" }),
	);
	expect(scheduler.queueEnabled(target)).toBe(true);
	queue = false;
	expect(scheduler.queueEnabled(target)).toBe(false);
	expect(deliver(3)).toBe(true);
	await scheduler.pass(target);
	expect(review).toHaveBeenCalledTimes(1);
	expect(stewardship).toHaveBeenCalledTimes(2);
	enabled = false;
	await scheduler.pass(target);
	expect(stewardship).toHaveBeenCalledTimes(2);
	scheduler.close();
	expect(deliver(5)).toBe(false);
});

it("aborts an active callback on shutdown and closes only once", async ({
	onTestFinished,
}) => {
	const f = await fixture();
	onTestFinished(f.close);
	const stop = vi.fn();
	const started = Promise.withResolvers<void>();
	const scheduler = await f.open({
		...policy,
		mode: "execute",
		schedules: {
			review: {
				...role,
				run: async (_, signal) => {
					started.resolve();
					await new Promise<void>((resolve) =>
						signal.addEventListener(
							"abort",
							() => {
								stop();
								resolve();
							},
							{ once: true },
						),
					);
				},
			},
		},
	});
	const tick = scheduler.pass(target);
	await started.promise;
	scheduler.close();
	scheduler.close();
	await tick;
	expect(stop).toHaveBeenCalledTimes(1);
	expect(scheduler.queueEnabled(target)).toBe(false);
});
