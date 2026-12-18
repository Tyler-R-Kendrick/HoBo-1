import type { PrincipalRef } from "@hobo/core";
import type { JsonValue } from "@hobo-labs/core/json";
import { isJsonObject, isJsonString } from "@hobo-labs/core/json-value";
import { type AuthContext, scopeAuthorizesCapability } from "./auth.js";
import type { ToolCallInput, ToolCallResult } from "./server.js";
import { type CapabilityScope, MCP_TOOL_PORT } from "./tool-surface.js";

type Action = "inspect-source" | "propose";
type AgentCommand =
	| Readonly<{
			kind: "action";
			preview?: true;
			request: Readonly<{
				app: string;
				verb: string;
				subjectId: string;
				params: object;
				expectedVersion?: number;
			}>;
	  }>
	| Readonly<{ kind: "invalid" | "read" | "help" }>;

export type CdAgentContext = Readonly<{
	tenant: string;
	subject: string;
	principal: PrincipalRef;
	app: string;
	camp: string;
	action: Action;
	subjectId: string;
	now: () => number;
	signal: AbortSignal;
}>;

export type CdReviewEvidence = Readonly<{
	tenant: string;
	app: string;
	camp: string;
	source: string;
	subscription: string;
	planDigest: string;
	targetId: string;
	expectedVersion: number;
	failedRevision: string;
	predecessor: string;
	compatible: boolean;
	metric: "error-rate" | "p95-latency" | "health-failures";
	observed: number;
	threshold: number;
	observedAt: number;
	expiresAt: number;
	evidenceRefs: readonly string[];
}>;

export type CdAgentHost = Readonly<{
	parse(argv: readonly string[]): AgentCommand | undefined;
	current(context: CdAgentContext): Promise<CdReviewEvidence | undefined>;
	preview?(
		body: Uint8Array,
		context: CdAgentContext,
	): Promise<
		Readonly<{ status: number; body: Uint8Array | AsyncIterable<Uint8Array> }>
	>;
	invoke(
		verb: Action,
		body: Uint8Array,
		context: CdAgentContext,
	): Promise<
		Readonly<{ status: number; body: Uint8Array | AsyncIterable<Uint8Array> }>
	>;
}>;

export function cdAgentCapability(
	app: string,
	camp: string,
	action: Action,
): CapabilityScope {
	return {
		port: MCP_TOOL_PORT,
		resource: `cd:app:${app}:camp:${camp}`,
		verb: action,
	};
}

function refusal(code: string): ToolCallResult {
	return {
		tool: "cd",
		ok: false,
		status: "denied",
		code,
		output: null,
		error: {
			code,
			message:
				"Use an authorized read or request review of a current, compatible release.",
		},
	};
}

function digest(value: JsonValue | undefined) {
	return isJsonString(value) && /^sha256:[0-9a-f]{64}$/u.test(value);
}

function safeEvidence(e: CdReviewEvidence, ctx: CdAgentContext) {
	const now = ctx.now();
	return (
		e.tenant === ctx.tenant &&
		e.app === ctx.app &&
		e.camp === ctx.camp &&
		e.compatible === true &&
		[e.planDigest, e.targetId, e.failedRevision, e.predecessor].every(digest) &&
		e.failedRevision !== e.predecessor &&
		Number.isSafeInteger(e.expectedVersion) &&
		e.expectedVersion >= 0 &&
		["error-rate", "p95-latency", "health-failures"].includes(e.metric) &&
		[e.observed, e.threshold].every(Number.isFinite) &&
		e.observed > e.threshold &&
		e.threshold >= 0 &&
		Number.isSafeInteger(e.observedAt) &&
		e.observedAt >= 0 &&
		e.observedAt <= now &&
		Number.isSafeInteger(e.expiresAt) &&
		e.expiresAt > now &&
		Array.isArray(e.evidenceRefs) &&
		e.evidenceRefs.length > 0 &&
		e.evidenceRefs.length <= 64 &&
		e.evidenceRefs.every(digest)
	);
}

function validArgs(args: readonly string[]) {
	if (
		!Array.isArray(args) ||
		args.length < 2 ||
		args.length > 24 ||
		!args.every(
			(v) =>
				isJsonString(v) &&
				v.length > 0 &&
				v.length <= 256 &&
				/^[ -~]+$/u.test(v),
		)
	)
		return false;
	const action = args[0] === "actions" ? args[1] : args[0];
	if (action !== "inspect-source" && action !== "propose") return false;
	const flags = args.filter((s) => s.startsWith("-"));
	return (
		flags.every((s) => /^--[a-z]+(?:-[a-z]+)*$/u.test(s)) &&
		new Set(flags).size === flags.length
	);
}

async function checked<T>(signal: AbortSignal, request: () => Promise<T>) {
	signal.throwIfAborted();
	let stop = () => {};
	try {
		const cancelled = new Promise<never>((_resolve, reject) => {
			stop = () => reject(new Error("cancelled"));
			signal.addEventListener("abort", stop, { once: true });
		});
		const result = await Promise.race([request(), cancelled]);
		signal.throwIfAborted();
		return result;
	} finally {
		signal.removeEventListener("abort", stop);
	}
}

const name = /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,95}$/u;

function validCamp(camp: string) {
	const parts = camp.split("/");
	return parts.length <= 2 && parts.every((part) => name.test(part));
}

export async function callCdTool(
	host: CdAgentHost | undefined,
	input: ToolCallInput,
	auth: AuthContext,
	now: () => number,
	signal: AbortSignal,
): Promise<ToolCallResult> {
	const denied = () => refusal("MCP_SCOPE_DENIED");
	try {
		if (
			!host ||
			Object.prototype.toString.call(input) !== "[object Object]" ||
			Object.keys(input).some((k) => k !== "args" && k !== "camp") ||
			!isJsonString(input.camp) ||
			!validCamp(input.camp) ||
			!input.args ||
			!validArgs(input.args) ||
			!auth.subject.trim() ||
			!auth.tenant.trim() ||
			!auth.principal.id.trim()
		)
			return denied();
		const { kind, id, delegatedBy } = auth.principal;
		if (kind !== "agent" && kind !== "service" && kind !== "user")
			return denied();
		const principal: PrincipalRef = { kind, id };
		if (delegatedBy) principal.delegatedBy = structuredClone(delegatedBy);
		const parsed = host.parse([...input.args]);
		if (parsed?.kind !== "action") return denied();
		const request = parsed.request;
		const { verb, app, subjectId, params } = request;
		if (
			(verb !== "inspect-source" && verb !== "propose") ||
			!name.test(app) ||
			!scopeAuthorizesCapability(
				auth.scope,
				cdAgentCapability(app, input.camp, verb),
			)
		)
			return denied();
		const preview = parsed.preview === true;
		if (
			preview !== input.args.includes("--preview") ||
			(preview &&
				(verb !== "propose" ||
					input.args.includes("--reviewed") ||
					input.args.includes("--idempotency-key")))
		)
			return denied();
		const inspect = host.preview;
		if (preview && !inspect) return denied();
		const ctx: CdAgentContext = Object.freeze({
			tenant: auth.tenant,
			subject: auth.subject,
			principal: Object.freeze(principal),
			app,
			camp: input.camp,
			action: verb,
			subjectId,
			now,
			signal,
		});
		const encoded = new TextEncoder().encode(JSON.stringify(request));
		const review = structuredClone(
			await checked(signal, () => host.current(ctx)),
		);
		if (!review) return denied();
		if (!safeEvidence(review, ctx)) return refusal("INSUFFICIENT_EVIDENCE");
		const proposing = verb === "propose" && !preview;
		if (verb === "propose") {
			if (
				request.expectedVersion !== review.expectedVersion ||
				request.subjectId !== review.predecessor ||
				!("targetId" in params) ||
				params.targetId !== review.targetId
			)
				return refusal("STALE_PLAN");
		} else if (
			subjectId !== review.source ||
			!("subscription" in params) ||
			params.subscription !== review.subscription
		)
			return denied();
		const result = await checked(signal, () => {
			if (!preview) return host.invoke(verb, encoded, ctx);
			if (!host.preview) throw new Error("Preview unavailable");
			return host.preview(encoded, ctx);
		});
		if (!(result.body instanceof Uint8Array) || result.body.length > 65536)
			return refusal("UNAVAILABLE");
		const response: JsonValue = JSON.parse(
			new TextDecoder("utf-8", { fatal: true }).decode(result.body),
		);
		if (!isJsonObject(response) || response.v !== 1)
			return refusal("UNAVAILABLE");
		const code = proposing ? "ACCEPTED" : "INSPECTED";
		if (
			response.reason !== code ||
			response.decision !== (proposing ? "accepted" : "inspected") ||
			result.status !== (proposing ? 202 : 200)
		) {
			const reason = response.reason;
			return refusal(
				isJsonString(reason) &&
					[
						"DENIED",
						"NOT_FOUND",
						"CONFLICT",
						"REVOKED",
						"STALE_PLAN",
						"INCOMPATIBLE",
						"UNKNOWN_OUTCOME",
						"THROTTLED",
						"SOURCE_PENDING",
					].includes(reason)
					? reason
					: "UNAVAILABLE",
			);
		}
		if (
			response.app !== app ||
			response.subjectId !== subjectId ||
			(proposing && !digest(response.operationId)) ||
			!Array.isArray(response.evidenceRefs) ||
			response.evidenceRefs.length > 64 ||
			!response.evidenceRefs.every(digest)
		)
			return refusal("UNAVAILABLE");
		const refs = response.evidenceRefs;
		if (
			preview &&
			(refs.length !== 6 ||
				refs[1] !== review.planDigest ||
				refs[2] !== review.targetId ||
				response.operationId !== undefined)
		)
			return refusal("STALE_PLAN");
		const live = await checked(signal, () => host.current(ctx));
		if (
			!live ||
			!safeEvidence(live, ctx) ||
			live.source !== review.source ||
			live.subscription !== review.subscription ||
			live.planDigest !== review.planDigest ||
			live.expectedVersion !== review.expectedVersion ||
			live.failedRevision !== review.failedRevision ||
			live.predecessor !== review.predecessor ||
			live.targetId !== review.targetId
		)
			return refusal("STALE_PLAN");
		const output = {
			...(preview && {
				preview: {
					idempotencyKey: refs[0],
					planDigest: refs[1],
					targetId: refs[2],
					sourceDigest: refs[3],
					policyVersion: refs[4],
					predecessor: refs[5],
				},
			}),
			app,
			camp: ctx.camp,
			reason: code,
			operationId: proposing ? response.operationId : undefined,
			evidenceRefs: [
				...new Set([...review.evidenceRefs, ...response.evidenceRefs]),
			],
			failure: {
				revision: review.failedRevision,
				metric: review.metric,
				observed: review.observed,
				threshold: review.threshold,
				observedAt: review.observedAt,
			},
			confidence: {
				basis: "observed threshold breach",
				limit: "The metric does not establish the cause.",
				expiresAt: review.expiresAt,
			},
			plan: {
				planDigest: review.planDigest,
				targetId: review.targetId,
				expectedVersion: review.expectedVersion,
				predecessor: review.predecessor,
			},
			inverse: {
				action: "restore",
				from: review.predecessor,
				to: review.failedRevision,
				requiresReview: true,
			},
			requiredReviewerRole: "approver",
			nextRead: ["hobo", "cd", "plans", "show", review.planDigest, "--json"],
		};
		return {
			ok: true,
			tool: "cd",
			status: proposing ? "review-requested" : "inspected",
			code,
			output,
		};
	} catch {
		return refusal(signal.aborted ? "MCP_CANCELLED" : "UNAVAILABLE");
	}
}
