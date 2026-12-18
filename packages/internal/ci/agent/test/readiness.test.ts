import { expect, it } from "vitest";
import { observeQueue } from "../src/planner.js";
import {
	assessReadiness,
	measureReadiness,
	type ReadinessObservation,
} from "../src/readiness.js";

const observedAt = "2026-11-06T12:00:00Z";
const queue = observeQueue({
	repository: "example/app",
	baseRef: "main",
	baseSha: "a".repeat(40),
	observedAt,
	entries: [1, 2, 3].map((number) => ({
		number,
		headSha: String(number).repeat(40),
		headRef: `pr-${number}`,
		enqueuedAt: observedAt,
		baseRef: number === 2 ? "pr-1" : "main",
		dependsOn: number === 2 ? [1] : [],
		changedPaths: ["pkg/a.ts"],
	})),
});
const [parent, entry] = queue.entries;
if (!parent || !entry) throw new Error("missing stack");
const current: ReadinessObservation = {
	entry,
	queue,
	diff: {
		baseSha: parent.headSha,
		headSha: entry.headSha,
		complete: true,
		paths: ["pkg/a.ts", "shared.lock"],
	},
	state: "open",
	checks: "success",
	ejected: false,
	review: "required",
	threads: [{ resolved: true, stale: true }],
	scope: {
		workspace: "pkg",
		requiredShared: new Set(["shared.lock"]),
		generated: new Set(["other/gen.ts"]),
		ownership: new Set(["CODEOWNERS"]),
	},
	reminders: { sent: 0, cooldownMs: 60000, quiet: false },
};
it("uses only the immediate parent, excludes legitimate shared inputs and suppresses stale assessments", () => {
	expect(assessReadiness(current)).toMatchObject({
		actions: [
			"coordinate-overlap",
			"obtain-required-review",
			"wait-for-dependencies",
		],
		overlaps: [3],
		unrelated: [],
	});
	for (const diff of [
		{ baseSha: queue.baseSha },
		{ headSha: parent.headSha },
		{ complete: false },
	]) {
		expect(
			assessReadiness({ ...current, diff: { ...current.diff, ...diff } }),
		).toMatchObject({ status: "refresh-evidence", remind: false });
	}
});
it("ranks ejection and runner issues ahead of scope and unresolved thread advice", () => {
	expect(
		assessReadiness({
			...current,
			diff: {
				...current.diff,
				paths: ["other/gen.ts", "pkg2/b.ts", "CODEOWNERS"],
			},
			checks: "infrastructure",
			ejected: true,
			threads: [...current.threads, { resolved: false, stale: true }],
		}),
	).toMatchObject({
		next: "inspect-queue-ejection",
		generated: ["other/gen.ts"],
		unrelated: ["other/gen.ts", "pkg2/b.ts", "CODEOWNERS"],
		ownership: ["CODEOWNERS"],
		actions: [
			"inspect-queue-ejection",
			"check-runner-availability",
			"verify-workspace-scope",
			"verify-stale-threads",
			"verify-ownership",
			"verify-generated-files",
			"obtain-required-review",
			"wait-for-dependencies",
		],
	});
	expect(assessReadiness({ ...current, checks: "flaky" })).toMatchObject({
		next: "investigate-flaky-checks",
		key: assessReadiness(current).key,
		remind: true,
	});
});
it("suppresses reminders during quiet hours, cooldown, draft and terminal states", () => {
	for (const state of ["draft", "closed", "merged"] as const)
		expect(assessReadiness({ ...current, state }).remind).toBe(false);
	for (const options of [
		{ quiet: true },
		{ lastSentAtMs: Date.parse(observedAt) - 1 },
	])
		expect(
			assessReadiness({
				...current,
				reminders: { ...current.reminders, ...options },
			}).remind,
		).toBe(false);
});
it("invalidates the same head when GitHub retargets the base", () => {
	const moved = observeQueue({
		...queue,
		entries: queue.entries.map((e) =>
			e.number === entry.number ? { ...e, baseRef: "main" } : e,
		),
	});
	expect(assessReadiness({ ...current, queue: moved })).toMatchObject({
		status: "refresh-evidence",
		remind: false,
	});
});
it("measures time to first readiness separately from duplicate notifications and quiet periods", () => {
	const samples = [0, 1, 2, 3, 4].map((minute): ReadinessObservation => {
		const observed = observeQueue({
			...queue,
			observedAt: new Date(
				Date.parse(observedAt) + minute * 60000,
			).toISOString(),
			entries: [parent],
		});
		return {
			...current,
			queue: observed,
			entry: parent,
			diff: {
				...current.diff,
				baseSha: queue.baseSha,
				headSha: parent.headSha,
			},
			review: minute >= 3 ? "satisfied" : "required",
			state: minute === 4 ? "merged" : "open",
			reminders: {
				sent: Math.min(2, minute),
				quiet: minute === 2,
				cooldownMs: 60000,
			},
		};
	});
	expect(measureReadiness(samples)).toEqual({
		readyAfterMs: 180000,
		eligible: 2,
		suppressed: 1,
		sent: 2,
		repeated: 1,
	});
	expect(measureReadiness(samples.slice(0, 3)).readyAfterMs).toBeNull();
	expect(() => measureReadiness(samples.reverse())).toThrow();
});
it("rejects counter resets, mixed PRs and equal timestamps", () => {
	const next = observeQueue({ ...queue, observedAt: "2026-11-06T12:01:00Z" });
	expect(() => measureReadiness([current, current])).toThrow();
	expect(() =>
		measureReadiness([current, { ...current, queue: next, entry: parent }]),
	).toThrow();
	expect(() =>
		measureReadiness([
			{ ...current, reminders: { ...current.reminders, sent: 1 } },
			{ ...current, queue: next },
		]),
	).toThrow();
});
