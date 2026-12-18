import { expect, it } from "vitest";
import {
	type PilotScope,
	type PilotWindow,
	pilotDashboard,
	pilotPermissions,
} from "../src/pilot.js";

const scope: PilotScope = {
	repository: "example/fixture",
	installation: 7,
	host: "offline",
	owner: "owner",
	backup: "backup",
	policy: "test",
	releaseDigest: "a".repeat(64),
	rollbackDigest: "b".repeat(64),
	dataBoundary: "synthetic only",
	expiresAtMs: 1000,
	windowMs: 100,
	maxTokens: 100,
	maxComments: 5,
	maxIssues: 1,
	observe: true,
	comments: false,
	issues: false,
};
const window: PilotWindow = {
	...scope,
	startedAtMs: 100,
	paused: false,
	tokens: 0,
	comments: 0,
	issues: 0,
};
it("rehearses empty-state observation and requires independent, bounded publication grants", () => {
	expect(
		pilotDashboard(scope, window, []).roles.every(
			(r) => r.state === "unobserved",
		),
	).toBe(true);
	const observe = pilotPermissions(scope, window, 101, () => true);
	expect(observe).toEqual({
		observe: true,
		allowed: new Set(),
		allowIssues: false,
	});
	const enabled = { ...scope, comments: true, issues: true };
	expect(
		pilotPermissions(enabled, { ...window, comments: 5 }, 101, () => true),
	).toEqual({ ...observe, allowIssues: true });
	expect(
		pilotPermissions(enabled, { ...window, issues: 1 }, 101, () => true)
			.allowed,
	).toEqual(new Set(["ci.review", "ci.readiness"]));
});
it("fails closed for stale, unsigned, paused or mismatched scopes and token exhaustion", () => {
	const blocked = { observe: false, allowed: new Set(), allowIssues: false };
	for (const change of [
		{ repository: "other/repo" },
		{ host: "other" },
		{ paused: true },
		{ tokens: 100 },
		{ startedAtMs: 0 },
	]) {
		expect(
			pilotPermissions(scope, { ...window, ...change }, 101, () => true),
		).toEqual(blocked);
	}
	expect(pilotPermissions(scope, window, 101, () => false)).toEqual(blocked);
	expect(
		pilotPermissions({ ...scope, backup: "owner" }, window, 101, () => true),
	).toEqual(blocked);
});
it("shows role health, lag, waiting, error reasons and quota pressure without raw event bodies", () => {
	const row = {
		role: "review",
		state: "waiting",
		writes: 0,
		duplicatesPrevented: 1,
		waitingForOwnerMs: 50,
		queueLagMs: 20,
	} as const;
	const view = pilotDashboard(scope, { ...window, comments: 5 }, [
		row,
		{
			...row,
			state: "failed",
			waitingForOwnerMs: 0,
			queueLagMs: 30,
			failure: "transport",
		},
	]);
	expect(view.quotas.comments.exhausted).toBe(true);
	expect(view.roles[0]).toMatchObject({
		state: "failed",
		waitingForOwnerMs: 50,
		queueLagMs: 30,
		writes: 0,
		duplicatesPrevented: 2,
		reasons: ["transport"],
	});
});
