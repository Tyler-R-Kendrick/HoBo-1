import type { Publication } from "./publication.js";

const roles = ["review", "stewardship", "analytics", "issues"] as const;
type Role = (typeof roles)[number];
export interface PilotScope {
	repository: string;
	installation: number;
	host: string;
	owner: string;
	backup: string;
	policy: string;
	releaseDigest: string;
	rollbackDigest: string;
	dataBoundary: string;
	expiresAtMs: number;
	windowMs: number;
	maxTokens: number;
	maxComments: number;
	maxIssues: number;
	observe: boolean;
	comments: boolean;
	issues: boolean;
}

export interface PilotWindow {
	installation: number;
	repository: string;
	policy: string;
	host: string;
	releaseDigest: string;
	startedAtMs: number;
	tokens: number;
	comments: number;
	issues: number;
	paused: boolean;
}

function natural(...values: number[]) {
	return values.every((value) => Number.isSafeInteger(value) && value >= 0);
}

export function pilotPermissions(
	input: PilotScope,
	window: PilotWindow,
	nowMs: number,
	verifyScope: (scope: Readonly<PilotScope>) => boolean,
) {
	const scope = Object.freeze({ ...input });
	const disabled = {
		observe: false,
		allowed: new Set<Publication["action"]>(),
		allowIssues: false,
	};
	if (
		window.paused !== false ||
		scope.observe !== true ||
		!scope.owner.trim() ||
		!scope.backup.trim() ||
		scope.owner.trim() === scope.backup.trim() ||
		!scope.dataBoundary.trim() ||
		!scope.repository ||
		!scope.policy ||
		!scope.host ||
		!scope.installation ||
		scope.releaseDigest === scope.rollbackDigest ||
		![scope.releaseDigest, scope.rollbackDigest].every((pin) =>
			/^[a-f0-9]{64}$/.test(pin),
		)
	)
		return disabled;
	if (
		scope.repository !== window.repository ||
		scope.installation !== window.installation ||
		scope.policy !== window.policy ||
		scope.host !== window.host ||
		scope.releaseDigest !== window.releaseDigest
	)
		return disabled;
	if (
		!natural(
			scope.installation,
			nowMs,
			window.startedAtMs,
			scope.expiresAtMs,
			scope.windowMs,
			scope.maxTokens,
			scope.maxComments,
			scope.maxIssues,
			window.tokens,
			window.comments,
			window.issues,
		) ||
		nowMs < window.startedAtMs ||
		nowMs - window.startedAtMs >= scope.windowMs ||
		scope.expiresAtMs <= nowMs ||
		window.tokens >= scope.maxTokens ||
		verifyScope(scope) !== true
	)
		return disabled;
	const allowed = new Set<Publication["action"]>();
	if (scope.comments === true && window.comments < scope.maxComments) {
		allowed.add("ci.review");
		allowed.add("ci.readiness");
	}
	return {
		observe: true,
		allowed,
		allowIssues: scope.issues === true && window.issues < scope.maxIssues,
	};
}

export interface PilotObservation {
	role: Role;
	state: "running" | "waiting" | "failed" | "paused" | "completed";
	failure?: "provider" | "scope" | "quota" | "storage" | "transport" | "policy";
	waitingForOwnerMs: number;
	queueLagMs: number;
	writes: number;
	duplicatesPrevented: number;
}

export function pilotDashboard(
	scope: PilotScope,
	window: PilotWindow,
	observations: readonly PilotObservation[],
) {
	if (
		scope.repository !== window.repository ||
		scope.installation !== window.installation ||
		scope.policy !== window.policy ||
		scope.host !== window.host ||
		scope.releaseDigest !== window.releaseDigest
	)
		throw new Error("mismatched pilot telemetry");
	function quota(used: number, limit: number) {
		if (!natural(used, limit)) throw new Error("invalid quota");
		return { used, limit, exhausted: used >= limit };
	}
	return {
		paused: window.paused,
		quotas: {
			tokens: quota(window.tokens, scope.maxTokens),
			comments: quota(window.comments, scope.maxComments),
			issues: quota(window.issues, scope.maxIssues),
		},
		roles: roles.map((role) => {
			const rows = observations.filter((o) => o.role === role);
			const reasons = new Set<PilotObservation["failure"]>();
			let writes = 0,
				duplicatesPrevented = 0,
				queueLagMs = 0,
				waitingForOwnerMs = 0;
			for (const row of rows) {
				if (
					!natural(
						row.writes,
						row.duplicatesPrevented,
						row.queueLagMs,
						row.waitingForOwnerMs,
					)
				)
					throw new Error("invalid pilot measurement");
				if (row.failure) reasons.add(row.failure);
				writes += row.writes;
				duplicatesPrevented += row.duplicatesPrevented;
				queueLagMs = Math.max(queueLagMs, row.queueLagMs);
				waitingForOwnerMs = Math.max(waitingForOwnerMs, row.waitingForOwnerMs);
			}
			return {
				role,
				state: rows.at(-1)?.state ?? "unobserved",
				writes,
				duplicatesPrevented,
				queueLagMs,
				waitingForOwnerMs,
				reasons: Array.from(reasons),
			};
		}),
	};
}
