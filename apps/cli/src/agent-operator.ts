import { createHash } from "node:crypto";
import type { CdContext } from "@hobo/cd-core";
import { type AuthContext, scopeAuthorizesCapability } from "@hobo/mcp";

type Role = "observer" | "ci-publisher" | "ci-queue" | "sre";
type Action = "publish-review" | "publish-issue" | "queue" | "reverse";
type Control = "deny" | "cancel" | "quarantine" | "resume";
type Ceiling = "observe" | "suggest" | "apply";

function rolePermits(role: Role, action: Action) {
	switch (role) {
		case "ci-publisher":
			return action === "publish-review" || action === "publish-issue";
		case "ci-queue":
			return action === "queue";
		case "sre":
			return action === "reverse";
		default:
			return false;
	}
}

interface RunBinding {
	readonly tenant: string;
	readonly owner: string;
	readonly agent: string;
	readonly run: string;
	readonly environment: string;
	readonly target: string;
	readonly revision: string;
	readonly policyDigest: string;
	readonly evidence: string;
	readonly expiresAtMs: number;
}

interface Authority {
	readonly caller: AuthContext;
	readonly digest: string;
	readonly expiresAtMs: number;
	current(): boolean;
}

interface Grant
	extends Pick<
		RunBinding,
		"tenant" | "environment" | "agent" | "policyDigest" | "target"
	> {
	readonly role: Role;
	readonly ceiling: Ceiling;
	readonly action: Action;
	readonly opensAtMs: number;
	readonly closesAtMs: number;
	readonly remaining: number;
	readonly nextAllowedMs: number;
	readonly confident: boolean;
	readonly reversalTested: boolean;
	readonly verifiedIndependently: boolean;
}

export function operatorDigest(run: RunBinding, action: Action | Control) {
	return createHash("sha256")
		.update(
			JSON.stringify([
				"hobo.operator/v1",
				run.tenant,
				run.owner,
				run.agent,
				run.run,
				run.environment,
				run.target,
				run.revision,
				run.policyDigest,
				run.evidence,
				run.expiresAtMs,
				action,
			]),
		)
		.digest("hex");
}

function permits(
	authority: Authority,
	run: RunBinding,
	action: Action | Control,
	now: number,
) {
	const { caller } = authority;
	return (
		!caller.monitoring &&
		Number.isSafeInteger(run.expiresAtMs) &&
		Boolean(
			run.agent &&
				run.owner &&
				run.tenant &&
				run.run &&
				run.target &&
				run.environment &&
				run.policyDigest &&
				run.revision &&
				run.evidence &&
				caller.subject,
		) &&
		caller.tenant === run.tenant &&
		caller.principal.kind === "user" &&
		Boolean(caller.principal.id) &&
		caller.principal.id !== run.agent &&
		caller.principal.id !== run.owner &&
		caller.subject !== run.agent &&
		caller.subject !== run.owner &&
		Number.isSafeInteger(now) &&
		Number.isSafeInteger(authority.expiresAtMs) &&
		authority.expiresAtMs > now &&
		authority.expiresAtMs <= run.expiresAtMs &&
		authority.digest === operatorDigest(run, action) &&
		scopeAuthorizesCapability(caller.scope, {
			port: "hobo:agent-control",
			resource: authority.digest,
			verb: action,
		}) &&
		authority.current() === true
	);
}

export function agentAutonomy(
	grant: Grant,
	action: Action,
	now: number,
): Ceiling {
	if (
		!rolePermits(grant.role, action) ||
		grant.action !== action ||
		grant.confident !== true ||
		!Number.isSafeInteger(now) ||
		!Number.isSafeInteger(grant.opensAtMs) ||
		!Number.isSafeInteger(grant.closesAtMs) ||
		now < grant.opensAtMs ||
		now >= grant.closesAtMs
	)
		return "observe";
	if (grant.ceiling === "suggest") return "suggest";
	return grant.ceiling === "apply" &&
		grant.reversalTested === true &&
		grant.verifiedIndependently === true &&
		Number.isSafeInteger(grant.remaining) &&
		grant.remaining > 0 &&
		Number.isSafeInteger(grant.nextAllowedMs) &&
		grant.nextAllowedMs <= now
		? "apply"
		: "observe";
}

interface OperatorLease {
	readonly run: RunBinding;
	readonly reviewer: Authority;
	readonly grant: Grant;
	consumeOnce(digest: string): Promise<boolean>;
	current(): boolean;
}

export interface OperatorPorts {
	now(): number;
	withExclusiveLease<T>(
		runId: string,
		fn: (lease: OperatorLease) => Promise<T | undefined>,
	): Promise<T | undefined>;
	interrupt(run: RunBinding, action: Control, reviewer: string): Promise<void>;
}

export function createAgentOperator(ports: OperatorPorts) {
	async function act<T>(
		runId: string,
		action: Action | Control,
		dispatch: (
			run: RunBinding,
			approvedBy: string,
			expiresAtMs: number,
		) => Promise<T>,
		check?: (run: RunBinding) => boolean,
	) {
		return ports.withExclusiveLease(runId, async (lease) => {
			const { run, reviewer, grant } = lease;
			const eligible = () => {
				const now = ports.now();
				if (
					run.run !== runId ||
					lease.current() !== true ||
					!permits(reviewer, run, action, now)
				)
					return false;
				if (action === "cancel" || action === "deny" || action === "quarantine")
					return true;
				if (
					grant.tenant !== run.tenant ||
					grant.environment !== run.environment ||
					grant.target !== run.target ||
					grant.policyDigest !== run.policyDigest ||
					grant.agent !== run.agent
				)
					return false;
				if (action === "resume")
					return (
						grant.confident === true &&
						now >= grant.opensAtMs &&
						now < grant.closesAtMs
					);
				return (
					agentAutonomy(grant, action, now) === "apply" && check?.(run) === true
				);
			};
			if (
				!eligible() ||
				!(await lease.consumeOnce(reviewer.digest)) ||
				!eligible()
			)
				return;
			return dispatch(run, reviewer.caller.principal.id, reviewer.expiresAtMs);
		});
	}
	return {
		control(runId: string, action: Control) {
			return act(runId, action, async (run, reviewer) => {
				await ports.interrupt(run, action, reviewer);
				return true;
			});
		},
		publish<T>(
			runId: string,
			action: "publish-review" | "publish-issue" | "queue",
			context: {
				tenant: string;
				agent: string;
				repository: string;
				revision: string;
				evidence: string;
			},
			send: (approvedBy: string, expiresAtMs: number) => Promise<T>,
		) {
			if (
				action !== "publish-review" &&
				action !== "publish-issue" &&
				action !== "queue"
			)
				return Promise.resolve(undefined);
			return act(
				runId,
				action,
				(_run, approvedBy, expiresAtMs) => send(approvedBy, expiresAtMs),
				(run) =>
					context.tenant === run.tenant &&
					context.agent === run.agent &&
					context.repository === run.target &&
					context.revision === run.revision &&
					context.evidence === run.evidence,
			);
		},
		reversal(runId: string) {
			return async <T>(
				proposal: {
					action: string;
					evidence: string;
					campId: string;
					current: string;
					predecessor: string;
					policyDigest: string;
					expiresAtMs: number;
				},
				ctx: CdContext,
				apply: (approval: {
					approvedBy: string;
					expiresAtMs: number;
					evidence: string;
				}) => Promise<T>,
			) => {
				const {
					action,
					campId,
					evidence,
					policyDigest,
					expiresAtMs,
					current,
					predecessor,
				} = proposal;
				if (action !== "reverse" || current === predecessor) return;
				return act(
					runId,
					"reverse",
					(run, approvedBy, expires) =>
						apply({ approvedBy, expiresAtMs: expires, evidence: run.evidence }),
					(run) =>
						ctx.signal?.aborted !== true &&
						ctx.tenant === run.tenant &&
						ctx.principal.kind === "agent" &&
						ctx.principal.delegatedBy === undefined &&
						ctx.principal.id === run.agent &&
						run.environment === campId &&
						run.target === predecessor &&
						run.revision === current &&
						run.policyDigest === policyDigest &&
						run.evidence === evidence &&
						run.expiresAtMs === expiresAtMs,
				);
			};
		},
	};
}
