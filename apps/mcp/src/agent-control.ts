import { z } from "zod";
import {
	type AuthContext,
	type AuthDecisionEvent,
	scopeAuthorizesCapability,
	type ToolCallInput,
	toolDecision,
} from "./auth.js";
import type { ToolCallResult } from "./server.js";
import {
	capabilityForTool,
	TOOL_INPUT_SCHEMA,
	type ToolDescriptor,
} from "./tool-surface.js";

const actions = ["cancel", "deny", "quarantine", "resume"] as const;
type Control = (typeof actions)[number];
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const query = z.strictObject({ args: z.tuple([digestSchema]) });

export interface AgentControlLease {
	readonly tenant: string;
	readonly subject: string;
	readonly reviewer: string;
	readonly owner: string;
	readonly agent: string;
	readonly action: Control;
	readonly digest: string;
	readonly expiresAtMs: number;
	current(): boolean;
	consumeOnce(): Promise<boolean>;
	interrupt(signal: AbortSignal): Promise<void>;
}

export interface AgentControlHost {
	current(auth: AuthContext): boolean;
	withExclusiveLease(
		auth: AuthContext,
		action: Control,
		digest: string,
		signal: AbortSignal,
		use: (lease: AgentControlLease) => Promise<boolean>,
	): Promise<boolean | undefined>;
}

function eligible(
	host: AgentControlHost,
	auth: AuthContext,
	action: Control,
	digest?: string,
) {
	try {
		return (
			!auth.monitoring &&
			auth.principal.kind === "user" &&
			!auth.principal.delegatedBy &&
			Boolean(auth.subject && auth.tenant && auth.principal.id) &&
			scopeAuthorizesCapability(
				auth.scope,
				capabilityForTool(`agent-${action}`),
			) &&
			auth.scope.some(
				(entry) =>
					entry.port === "hobo:agent-control" &&
					digestSchema.safeParse(entry.resource).success &&
					(digest === undefined || entry.resource === digest) &&
					entry.verbs.includes(action),
			) &&
			host.current(auth) === true
		);
	} catch {
		return false;
	}
}

export function agentControls(options: {
	host: AgentControlHost | undefined;
	clock: () => number;
	now: () => string;
	nextSeq: () => number;
	record: (event: AuthDecisionEvent) => void;
}) {
	const { host } = options;
	function list(auth: AuthContext): ToolDescriptor[] {
		if (!host) return [];
		return actions
			.filter((action) => eligible(host, auth, action))
			.map((action) => ({
				name: `agent-${action}`,
				verb: `agent-${action}`,
				role: "operator",
				capability: capabilityForTool(`agent-${action}`),
				summary:
					"Apply " +
					action +
					" to the authorized agent run. Supply the single current review digest in args.",
				inputSchema: TOOL_INPUT_SCHEMA,
			}));
	}
	function resolve(name: string) {
		return actions.find((action) => `agent-${action}` === name);
	}
	async function call(
		action: Control,
		input: ToolCallInput,
		auth: AuthContext,
		correlationId: string,
		cancel?: AbortSignal,
	): Promise<ToolCallResult> {
		const name = `agent-${action}`;
		const signal = cancel ?? new AbortController().signal;
		const parsed = query.safeParse(input);
		const digest = parsed.data?.args[0];
		const subject = auth.subject;
		const tenant = auth.tenant;
		const reviewer = auth.principal.id;
		let entered = false;
		let sent = false;
		let done = false;
		try {
			if (
				host &&
				digest &&
				!signal.aborted &&
				eligible(host, auth, action, digest)
			) {
				const result = await host.withExclusiveLease(
					auth,
					action,
					digest,
					signal,
					async (lease) => {
						if (entered) return false;
						entered = true;
						const valid = () => {
							const now = options.clock();
							return (
								!signal.aborted &&
								Number.isSafeInteger(now) &&
								Number.isSafeInteger(lease.expiresAtMs) &&
								lease.expiresAtMs > now &&
								Boolean(lease.owner && lease.agent) &&
								lease.tenant === tenant &&
								lease.subject === subject &&
								lease.reviewer === reviewer &&
								auth.tenant === tenant &&
								auth.subject === subject &&
								auth.principal.id === reviewer &&
								![lease.agent, lease.owner].includes(reviewer) &&
								![lease.agent, lease.owner].includes(subject) &&
								lease.action === action &&
								lease.digest === digest &&
								lease.current() === true &&
								eligible(host, auth, action, digest)
							);
						};
						if (!valid() || (await lease.consumeOnce()) !== true || !valid())
							return false;
						sent = true;
						await lease.interrupt(signal);
						done = true;
						return true;
					},
				);
				if (result !== true) done = false;
			}
		} catch {
			done = false;
		}
		const ok =
			done &&
			!signal.aborted &&
			Boolean(host && eligible(host, auth, action, digest));
		const decision = toolDecision({
			name,
			auth,
			correlationId,
			seq: options.nextSeq(),
			now: options.now(),
			effect: sent ? "allow" : "deny",
			reason: ok
				? "agent control acknowledged"
				: sent
					? "agent control requires reconciliation"
					: "agent control unavailable",
		});
		options.record(decision.event);
		if (ok)
			return {
				ok: true,
				tool: name,
				status: "ok",
				code: "HOBO_OK",
				output: { ok: true },
				decision,
			};
		const code = sent ? "MCP_CONTROL_UNCERTAIN" : "MCP_SCOPE_DENIED";
		return {
			ok: false,
			tool: name,
			status: "denied",
			code,
			output: null,
			decision,
			error: { code, message: decision.reason },
		};
	}
	return { list, resolve, call };
}
