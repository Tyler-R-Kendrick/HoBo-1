import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
	checkObservationQuery,
	checkObservationSource,
	parseObservationBatch,
	parseObservationPage,
} from "./_generated/cue/mcp_observations/parse.js";
import type {
	ObservationRow,
	ObservationSource,
} from "./_generated/cue/mcp_observations/types.js";
import { auditWindow } from "./audit-window.js";
import {
	type AuthContext,
	type AuthDecisionEvent,
	scopeAuthorizesCapability,
	type ToolCallInput,
	toolDecision,
} from "./auth.js";
import { createReadLimiter } from "./rate-limit.js";
import type { ToolCallResult } from "./server.js";
import {
	capabilityForTool,
	TOOL_INPUT_SCHEMA,
	type ToolDescriptor,
} from "./tool-surface.js";

export type ObservationApproval = (request: {
	auth: AuthContext;
	source: ObservationSource;
	signal: AbortSignal;
}) => Promise<"approved" | "pending" | "denied">;

export type ObservationProjection = (request: {
	principal: AuthContext["principal"];
	grantVersion: string;
	tenant: string;
	subject: string;
	camp: string;
	cwd: string;
	after: number;
	limit: number;
	signal: AbortSignal;
}) => Promise<{ rows: readonly ObservationRow[]; more: boolean }>;

export type ObservationProjections = Partial<
	Record<ObservationSource, ObservationProjection>
>;

const admit = Symbol("observation-budget");

export type ObservationBudget = {
	readonly [admit]: ReturnType<typeof createReadLimiter>;
};

export function createObservationBudget(): ObservationBudget {
	return Object.freeze({
		[admit]: createReadLimiter({
			capacity: 10,
			refillTokens: 1,
			refillIntervalMs: 1000,
		}),
	});
}

export function createObservationReader(options: {
	budget?: ObservationBudget;
	projections?: ObservationProjections;
	approval?: ObservationApproval;
	clock: () => number;
	now: () => string;
	nextSeq: () => number;
	record: (event: AuthDecisionEvent) => void;
}) {
	const key = randomBytes(32);
	const audit = new WeakMap<object, ReturnType<typeof auditWindow>>();
	function history(grant: NonNullable<AuthContext["monitoring"]>) {
		let window = audit.get(grant);
		if (!window) {
			window = auditWindow(options.clock);
			audit.set(grant, window);
		}
		return window;
	}
	const limit = (options.budget ?? createObservationBudget())[admit];
	const sources = new Map<ObservationSource, ObservationProjection>();
	for (const [name, projection] of Object.entries(options.projections ?? {})) {
		const source = checkObservationSource(name);
		if (source.ok && projection) sources.set(source.value, projection);
	}
	function visible(auth: AuthContext, name: ObservationSource) {
		return (
			(name === "governance-audit" || sources.has(name)) &&
			auth.monitoring?.permits(auth, name) === true &&
			scopeAuthorizesCapability(auth.scope, capabilityForTool(name))
		);
	}
	function list(auth: AuthContext): ToolDescriptor[] {
		const names = new Set<ObservationSource>(sources.keys());
		names.add("governance-audit");
		return Array.from(names)
			.filter((name) => visible(auth, name))
			.map((name) => ({
				name,
				role: "observer",
				verb: name,
				capability: capabilityForTool(name),
				summary:
					"Read 25 scoped records per page within 3 seconds. Burst 10, refill 1/s per subject and per principal within each tenant. Pass no args initially, then just the returned cursor within one minute.",
				inputSchema: TOOL_INPUT_SCHEMA,
			}));
	}
	function remember(auth: AuthContext, event: AuthDecisionEvent) {
		if (!auth.monitoring || !visible(auth, "governance-audit")) return;
		history(auth.monitoring).append(event);
	}
	async function read(
		name: ObservationSource,
		input: ToolCallInput,
		auth: AuthContext,
		correlationId: string,
		cancel?: AbortSignal,
	): Promise<ToolCallResult> {
		const grant = auth.monitoring;
		const allowed = visible(auth, name);
		const decide = (allowed: boolean, reason: string) => {
			const decision = toolDecision({
				auth,
				name,
				correlationId,
				effect: allowed ? "allow" : "deny",
				reason,
				seq: options.nextSeq(),
				now: options.now(),
			});
			options.record(decision.event);
			return decision;
		};
		const refuse = (code: string): ToolCallResult => ({
			tool: name,
			decision: decide(false, code),
			ok: false,
			status: "denied",
			code,
			output: null,
			error: { code, message: "Observation unavailable" },
		});
		if (!allowed || !grant || !visible(auth, name))
			return refuse("MCP_SCOPE_DENIED");
		const now = options.clock();
		if (!limit(auth, now)) return refuse("MCP_RATE_LIMITED");
		const query = checkObservationQuery(input);
		if (!query.ok) return refuse("MCP_INPUT_INVALID");
		const { camp, cwd, version } = grant;
		const projection = sources.get(name);
		const local = projection ? undefined : history(grant);
		function sign(seq: number, expires: number) {
			const mac = createHmac("sha256", key)
				.update(
					JSON.stringify([
						auth.tenant,
						auth.subject,
						auth.principal.kind,
						auth.principal.id,
						auth.principal.delegatedBy,
						name,
						camp,
						cwd,
						version,
						local?.id,
						seq,
						expires,
					]),
				)
				.digest("base64url");
			return `${seq}.${expires}.${mac}`;
		}
		const cursor = query.value.args?.[0];
		let after = 0;
		if (cursor) {
			const [seq, expiry] = cursor.split(".").map(Number);
			const expected = sign(seq, expiry);
			if (
				!Number.isSafeInteger(seq) ||
				expiry <= now ||
				cursor.length !== expected.length ||
				!timingSafeEqual(Buffer.from(cursor), Buffer.from(expected))
			)
				return refuse("MCP_CURSOR_INVALID");
			after = seq;
		}
		const signal = AbortSignal.any([
			AbortSignal.timeout(3000),
			...(cancel ? [cancel] : []),
		]);
		let abort: () => void;
		try {
			signal.throwIfAborted();

			if (signal.aborted || !visible(auth, name))
				return refuse("MCP_SCOPE_DENIED");
			const stopped = new Promise<never>((_, reject) => {
				abort = () => reject(signal.reason);
				signal.addEventListener("abort", abort, { once: true });
			});
			if (options.approval) {
				const approval = await Promise.race([
					stopped,
					options.approval({ auth, source: name, signal }),
				]);
				if (signal.aborted || !visible(auth, name))
					return refuse("MCP_SCOPE_DENIED");
				if (approval === "pending") return refuse("MCP_OWNER_APPROVAL_PENDING");
				if (approval !== "approved") return refuse("MCP_SCOPE_DENIED");
				if (cursor && Number(cursor.split(".")[1]) <= options.clock())
					return refuse("MCP_CURSOR_INVALID");
			}
			const decision = decide(true, "scoped projection");
			if (signal.aborted || !visible(auth, name))
				return refuse("MCP_SCOPE_DENIED");
			const recent = local?.page(after);
			if (local && !recent) return refuse("MCP_CURSOR_INVALID");
			const batch = parseObservationBatch(
				projection
					? await Promise.race([
							stopped,
							projection({
								tenant: auth.tenant,
								subject: auth.subject,
								principal: auth.principal,
								grantVersion: version,
								camp,
								cwd,
								after,
								limit: 25,
								signal,
							}),
						])
					: recent,
			);
			if (signal.aborted || !visible(auth, name))
				return refuse("MCP_SCOPE_DENIED");
			if (cursor && Number(cursor.split(".")[1]) <= options.clock())
				return refuse("MCP_CURSOR_INVALID");
			if (!batch.rows || (batch.more && !batch.rows.length))
				return refuse("MCP_INVALID_PROJECTION");
			for (const row of batch.rows) {
				if (row.agentPhase !== undefined && name !== "agent-activity")
					return refuse("MCP_INVALID_PROJECTION");
				if (row.seq <= after) return refuse("MCP_INVALID_PROJECTION");
				after = row.seq;
			}
			const page = {
				schemaVersion: "hobo.observations/v1",
				source: name,
				rows: batch.rows,
				complete: !batch.more,
			};
			const output = parseObservationPage(
				batch.more ? { ...page, cursor: sign(after, now + 60000) } : page,
			);
			return {
				tool: name,
				decision,
				status: "ok",
				code: "HOBO_OK",
				ok: true,
				output,
			};
		} catch {
			if (signal.aborted) return refuse("MCP_CANCELLED");
			if (!visible(auth, name)) return refuse("MCP_SCOPE_DENIED");
			return refuse("MCP_INVALID_PROJECTION");
		} finally {
			if (abort) signal.removeEventListener("abort", abort);
		}
	}
	return { list, read, remember };
}
