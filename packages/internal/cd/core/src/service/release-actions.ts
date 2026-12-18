import type { DurableEventStore, JsonValue, PrincipalRef } from "@hobo/core";
import { parseBudgetPolicyDocumentJson } from "@hobo/core";
import {
	containsProviderCredential,
	EMBEDDED_ACCESS_CREDENTIAL,
} from "@hobo/secrets-locators/credential-patterns";
import {
	checkReleaseActionReason,
	checkReleaseActionRequest,
	checkReleaseActionResponse,
	type ParsedReleaseActionRequest,
} from "../_generated/cue/release_actions/parse.js";
import type {
	ReleaseActionReason,
	ReleaseActionRequest,
	ReleaseActionResponse,
} from "../_generated/cue/release_actions/types.js";
import { parseDigest } from "../artifacts/digest.js";
import { principalKey } from "../authz/authorizer.js";
import type { ReleaseDecision } from "../authz/release.js";
import type {
	CdContext,
	Digest,
	FeedRequest,
	FeedResponse,
	Outcome,
} from "../ports.js";
import {
	digestOf,
	isJsonObject,
	isText,
	toJsonValue,
} from "../promotion/journal.js";
import {
	type OperationEvidence,
	releaseOperationId,
} from "../reconcile/release-operations.js";

import {
	type ReleaseProposalReads,
	readProposal,
	refuseProposal,
} from "./release-proposal.js";

export type { ReleaseProposalReads } from "./release-proposal.js";

import { releaseActionOpenApi } from "./release-action-openapi.js";

export type {
	ReleaseActionReason,
	ReleaseActionRequest,
	ReleaseActionResponse,
};

export const RELEASE_ACTION_REASONS = {
	INSPECTED: [200, "Review the scoped source evidence."],
	ACCEPTED: [202, "Follow the durable operation to observe completion."],
	INVALID_REQUEST: [
		400,
		"Send a strict version 1 action with the required subject and parameters.",
	],
	METHOD_NOT_ALLOWED: [405, "Send a POST to the selected release action."],
	PAYLOAD_TOO_LARGE: [413, "Limit the release action body to 65536 bytes."],
	UNSUPPORTED_MEDIA_TYPE: [415, "Send the request as UTF-8 application/json."],
	UNAUTHENTICATED: [401, "Authenticate the operator session."],
	DENIED: [403, "Request this action on the selected application and subject."],
	NOT_FOUND: [404, "Select a visible subject in this application."],
	UNAVAILABLE: [
		503,
		"Restore the required service and inspect the operation before continuing.",
	],
	THROTTLED: [429, "Wait for the operator rate limit to reset."],
	UNSUPPORTED: [422, "Select a supported action for this destination."],
	BUILD_REQUIRED: [422, "Publish a completed compatible output upstream."],
	SOURCE_PENDING: [409, "Wait for the pinned source to become available."],
	SOURCE_DENIED: [403, "Use an approved source connection in this tenant."],
	SOURCE_UNSUPPORTED: [422, "Choose a supported immutable source."],
	SOURCE_CANCELLED: [
		503,
		"Inspect the interrupted source request before continuing.",
	],
	LIMIT_EXCEEDED: [422, "Reduce the selection to the supported size."],
	INTEGRITY_MISMATCH: [
		422,
		"Verify the original digest and replace the mismatched selection.",
	],
	UNTRUSTED_PUBLISHER: [
		422,
		"Obtain valid publisher evidence for this exact revision.",
	],
	WRONG_TARGET: [422, "Verify the selected account, project and destination."],
	INCOMPATIBLE: [422, "Select a compatible revision and recovery procedure."],
	APPROVAL_REQUIRED: [
		403,
		"Request independent approval for this plan and scope.",
	],
	SELF_APPROVAL: [
		403,
		"Use an independent approver outside the proposal delegation chain.",
	],
	STALE_PLAN: [409, "Inspect current state and review a new plan."],
	CONFLICT: [409, "Compare the current operation and its original request."],
	UNKNOWN_OUTCOME: [
		409,
		"Hold further writes and reconcile provider evidence with an incident operator.",
	],
	INSUFFICIENT_EVIDENCE: [422, "Obtain fresh evidence for the exact subject."],
	RECOVERY_UNAVAILABLE: [
		422,
		"Select a retrievable and compatible recovery target.",
	],
	REVOKED: [403, "Refresh current role, approval and delegation authority."],
} as const satisfies Record<ReleaseActionReason, readonly [number, string]>;

export type ReleaseActionVerb = ReleaseActionRequest["verb"];
export type ReleaseActionRole =
	| "reader"
	| "proposal-agent"
	| "approver"
	| "executor"
	| "incident-operator";
const permissions = {
	reader: ["inspect-source"],
	"proposal-agent": ["inspect-source", "adopt", "propose"],
	approver: ["inspect-source", "approve", "reject"],
	executor: ["inspect-source", "execute", "pause", "resume", "retry"],
	"incident-operator": [
		"inspect-source",
		"pause",
		"recover",
		"resolve-uncertain",
	],
} satisfies Record<ReleaseActionRole, ReleaseActionVerb[]>;

export type ReleaseActionSubject = Readonly<{
	tenant: string;
	app: string;
	subjectId: string;
	version: number;
	generation: number;
	targetId: Digest;
	stepId: string;
	operation?: string;
	planDigest: Digest;
	expiresAt: number;
	proposer?: PrincipalRef;
	state: "ready" | "paused" | "retryable" | "uncertain";
	retrySafe?: boolean;
}>;
export type ReleaseActionIntent = Readonly<{
	operationId: Digest;
	requestDigest: Digest;
	subject: ReleaseActionSubject;
	request: ParsedReleaseActionRequest;
}>;
type Result = Promise<Outcome<readonly Digest[]>>;
export interface ReleaseActionPorts {
	readonly proposals?: ReleaseProposalReads;
	readonly tenant: string;
	readonly journal: Pick<DurableEventStore, "read" | "append">;
	role(
		principal: PrincipalRef,
		scope: Pick<ReleaseActionRequest, "app" | "subjectId" | "verb">,
		ctx: CdContext,
	): Promise<ReleaseActionRole | undefined>;
	current(
		request: ParsedReleaseActionRequest,
		ctx: CdContext,
	): Promise<ReleaseActionSubject | undefined>;
	authorize(
		request: ParsedReleaseActionRequest,
		subject: ReleaseActionSubject,
		ctx: CdContext,
	): Promise<Pick<ReleaseDecision, "allowed" | "reason">>;
	providerEvidence(
		operationId: string,
		ctx: CdContext,
	): Promise<OperationEvidence>;
	sources: {
		inspect(request: ParsedReleaseActionRequest, ctx: CdContext): Result;
	};
	releases: { adopt(command: ReleaseActionIntent, ctx: CdContext): Result };
	decisions: { review(command: ReleaseActionIntent, ctx: CdContext): Result };
	controller: {
		admit?(command: ReleaseActionIntent, ctx: CdContext): Result;
		dispatch(
			command: ReleaseActionIntent,
			ctx: CdContext,
		): Promise<Awaited<Result> & { readonly pending?: boolean }>;
	};
}

function response(
	reason: ReleaseActionReason,
	observedAt: number,
	request?: ReleaseActionRequest,
	operationId?: Digest,
	evidenceRefs: readonly string[] = [],
): ReleaseActionResponse {
	const decision =
		reason === "INSPECTED"
			? "inspected"
			: reason === "ACCEPTED"
				? "accepted"
				: reason === "UNKNOWN_OUTCOME"
					? "uncertain"
					: "denied";
	return {
		v: 1,
		decision,
		reason,
		observedAt,
		remediation: RELEASE_ACTION_REASONS[reason][1],
		evidenceRefs: [...evidenceRefs],
		...(request
			? { app: request.app, subjectId: request.subjectId }
			: undefined),
		...(operationId ? { operationId } : undefined),
	};
}
function failure(code?: string): ReleaseActionReason {
	const parsed = checkReleaseActionReason(code);
	return parsed.ok &&
		parsed.value !== "ACCEPTED" &&
		parsed.value !== "INSPECTED"
		? parsed.value
		: "UNAVAILABLE";
}
function chain(actor: PrincipalRef) {
	const result: PrincipalRef[] = [];
	for (
		let person: PrincipalRef | undefined = actor;
		person;
		person = person.delegatedBy
	) {
		if (
			!person.id.trim() ||
			result.length >= 16 ||
			result.some((p) => principalKey(p) === principalKey(person))
		)
			return [];
		result.push(person);
	}
	return result;
}
function sensitive(request: ReleaseActionRequest | ReleaseActionResponse) {
	const wire = JSON.stringify(request);
	return (
		wire.length > 65536 ||
		containsProviderCredential(wire) ||
		EMBEDDED_ACCESS_CREDENTIAL.test(wire) ||
		/\b(?:bearer\s+|eyJ[\w-]+\.eyJ[\w-]+\.|(?:password|secret|token)\s*[:=])/iu.test(
			wire,
		)
	);
}
export function parseReleaseActionRequest(
	input: ReleaseActionRequest | JsonValue,
): ParsedReleaseActionRequest | undefined {
	const parsed = checkReleaseActionRequest(structuredClone(input));
	if (!parsed.ok || sensitive(parsed.value)) return;
	Object.freeze(parsed.value.params);
	return Object.freeze(parsed.value);
}
export function parseReleaseActionResponse(
	input: ReleaseActionResponse | JsonValue | undefined,
): ReleaseActionResponse | undefined {
	const parsed = checkReleaseActionResponse(input);
	if (!parsed.ok) return;
	const value = parsed.value;
	if (
		value.decision !== response(value.reason, value.observedAt).decision ||
		value.remediation !== RELEASE_ACTION_REASONS[value.reason][1]
	)
		return;
	if (value.decision === "accepted" && !value.operationId) return;
	if (
		value.operationId &&
		value.decision !== "accepted" &&
		value.decision !== "uncertain"
	)
		return;
	if (Boolean(value.app) !== Boolean(value.subjectId)) return;
	if ((value.decision === "inspected" || value.operationId) && !value.app)
		return;
	if (sensitive(value)) return;
	return value;
}
function guard(
	request: ParsedReleaseActionRequest,
	subject: ReleaseActionSubject,
	ctx: CdContext,
): ReleaseActionReason | undefined {
	if (
		subject.tenant !== ctx.tenant ||
		subject.app !== request.app ||
		subject.subjectId !== request.subjectId
	)
		return "NOT_FOUND";
	if (
		!Number.isSafeInteger(subject.version) ||
		subject.version < 0 ||
		!Number.isSafeInteger(subject.generation) ||
		subject.generation < 0 ||
		!subject.stepId ||
		(subject.operation !== undefined &&
			(!isText(subject.operation) ||
				!/^[!-~]{1,128}$/u.test(subject.operation) ||
				containsProviderCredential(subject.operation) ||
				EMBEDDED_ACCESS_CREDENTIAL.test(subject.operation))) ||
		!isText(subject.planDigest) ||
		!parseDigest(subject.planDigest) ||
		!isText(subject.targetId) ||
		!parseDigest(subject.targetId)
	)
		return "INSUFFICIENT_EVIDENCE";
	if (
		!Number.isSafeInteger(subject.expiresAt) ||
		subject.expiresAt <= ctx.now()
	)
		return "STALE_PLAN";
	if (request.verb === "inspect-source") return;
	if (request.expectedVersion !== subject.version) return "STALE_PLAN";
	if (
		"planDigest" in request.params &&
		request.params.planDigest !== subject.planDigest
	)
		return "STALE_PLAN";
	if (
		request.verb === "propose" &&
		request.params.targetId !== subject.targetId
	)
		return "WRONG_TARGET";
	if (request.verb === "approve" || request.verb === "reject") {
		if (!subject.proposer || !chain(subject.proposer).length)
			return "APPROVAL_REQUIRED";
		const ids = chain(subject.proposer).map(principalKey);
		if (chain(ctx.principal).some((actor) => ids.includes(principalKey(actor))))
			return "SELF_APPROVAL";
	}
	if (request.verb === "resolve-uncertain")
		return subject.state === "uncertain" ? undefined : "CONFLICT";
	if (subject.state === "uncertain" && request.verb !== "pause")
		return "UNKNOWN_OUTCOME";
	if (
		request.verb === "retry" &&
		(subject.state !== "retryable" || subject.retrySafe !== true)
	)
		return "CONFLICT";
	if (request.verb === "resume" && subject.state !== "paused")
		return "CONFLICT";
	return;
}

export function createReleaseActionService(ports: ReleaseActionPorts) {
	const active = new Map<
		string,
		{ digest: Digest; result: Promise<ReleaseActionResponse> }
	>();
	async function permitted(request: ReleaseActionRequest, ctx: CdContext) {
		const people = chain(ctx.principal);
		if (!people.length || ctx.signal?.aborted || ctx.tenant !== ports.tenant)
			return false;
		if (
			["approve", "reject", "resolve-uncertain"].includes(request.verb) &&
			ctx.principal.kind !== "user"
		)
			return false;
		for (const principal of people) {
			if (
				principal.kind === "agent" &&
				!["inspect-source", "adopt", "propose"].includes(request.verb)
			)
				return false;
			const role = await ports.role(
				principal,
				{ app: request.app, subjectId: request.subjectId, verb: request.verb },
				ctx,
			);
			if (
				!role ||
				!Object.hasOwn(permissions, role) ||
				!permissions[role].some((verb) => verb === request.verb)
			)
				return false;
		}
		return true;
	}
	async function preview(input: ReleaseActionRequest, context: CdContext) {
		try {
			const request = parseReleaseActionRequest(input);
			if (request?.verb !== "propose") return refuseProposal("INVALID_REQUEST");
			const ctx = Object.freeze({
				...context,
				principal: structuredClone(context.principal),
			});
			if (!(await permitted(request, ctx))) return refuseProposal("DENIED");
			const subject = structuredClone(await ports.current(request, ctx));
			if (!subject) return refuseProposal("NOT_FOUND");
			const reason = guard(request, subject, ctx);
			if (reason) return refuseProposal(reason);
			const result = await readProposal(ports.proposals, request, subject, ctx);
			if (!result.ok) return result;
			if (!(await permitted(request, ctx))) return refuseProposal("REVOKED");
			const current = await ports.current(request, ctx);
			if (
				!current ||
				digestOf(current) !== digestOf(subject) ||
				ctx.now() >= subject.expiresAt
			)
				return refuseProposal("STALE_PLAN");
			if (ctx.signal?.aborted) return refuseProposal("REVOKED");
			return result;
		} catch {
			return refuseProposal("UNAVAILABLE");
		}
	}
	async function checkProposal(
		request: ParsedReleaseActionRequest,
		subject: ReleaseActionSubject,
		ctx: CdContext,
	) {
		if (
			request.verb !== "propose" ||
			(!ports.proposals &&
				!chain(ctx.principal).some((p) => p.kind === "agent"))
		)
			return;
		const result = await readProposal(ports.proposals, request, subject, ctx);
		if (!result.ok) return result.reason;
		const live = await ports.current(request, ctx);
		if (
			!live ||
			digestOf(live) !== digestOf(subject) ||
			result.command.idempotencyKey !== request.idempotencyKey
		)
			return "STALE_PLAN";
		return;
	}
	async function call(
		request: ParsedReleaseActionRequest,
		subject: ReleaseActionSubject,
		ctx: CdContext,
		operation?: ReleaseActionIntent,
	): Promise<ReleaseActionResponse> {
		const denied = (reason: ReleaseActionReason) => response(reason, ctx.now());
		if (!(await permitted(request, ctx))) return denied("REVOKED");
		const refreshed = await ports.current(request, ctx);
		if (!refreshed || digestOf(refreshed) !== digestOf(subject))
			return denied("STALE_PLAN");
		const issue = guard(request, refreshed, ctx);
		if (issue) return denied(issue);
		if (request.verb === "resolve-uncertain") {
			const evidence = await ports.providerEvidence(request.subjectId, ctx);
			if (
				evidence.status === "unknown" ||
				evidence.status !== request.params.outcome ||
				evidence.evidenceDigest !== request.params.evidenceDigest
			)
				return denied("INSUFFICIENT_EVIDENCE");
		}
		const decision = await ports.authorize(request, refreshed, ctx);
		if (!decision.allowed || decision.reason !== "AUTHORIZED")
			return denied(failure(decision.reason));
		const issueAfterAuthorization = await checkProposal(request, subject, ctx);
		if (issueAfterAuthorization) return denied(issueAfterAuthorization);
		if (
			!(await permitted(request, ctx)) ||
			ctx.signal?.aborted ||
			ctx.now() >= subject.expiresAt
		)
			return denied("REVOKED");
		let result: Awaited<Result>;
		try {
			if (request.verb === "inspect-source")
				result = await ports.sources.inspect(request, ctx);
			else if (!operation) return denied("INVALID_REQUEST");
			else if (request.verb === "adopt")
				result = await ports.releases.adopt(operation, ctx);
			else if (
				request.verb === "propose" ||
				request.verb === "approve" ||
				request.verb === "reject"
			)
				result = await ports.decisions.review(operation, ctx);
			else if (
				request.verb === "execute" ||
				request.verb === "pause" ||
				request.verb === "resume" ||
				request.verb === "recover" ||
				request.verb === "retry" ||
				request.verb === "resolve-uncertain"
			)
				result = await ports.controller.dispatch(operation, ctx);
			else return denied("UNSUPPORTED");
		} catch {
			return operation
				? response("UNKNOWN_OUTCOME", ctx.now(), request, operation.operationId)
				: denied("UNAVAILABLE");
		}
		if (!result.ok) {
			const reason = failure(result.reasons[0]?.code);
			return operation && reason === "UNKNOWN_OUTCOME"
				? response(reason, ctx.now(), request, operation.operationId)
				: denied(reason);
		}
		if (
			!Array.isArray(result.value) ||
			result.value.length > 64 ||
			result.value.some((item) => !isText(item) || !parseDigest(item))
		)
			return operation
				? response("UNKNOWN_OUTCOME", ctx.now(), request, operation.operationId)
				: denied("INSUFFICIENT_EVIDENCE");
		return response(
			operation ? "ACCEPTED" : "INSPECTED",
			ctx.now(),
			request,
			operation?.operationId,
			result.value,
		);
	}
	async function run(
		request: ParsedReleaseActionRequest,
		ctx: CdContext,
		stream: string,
		requestDigest: Digest,
	) {
		const denied = (reason: ReleaseActionReason) => response(reason, ctx.now());
		async function recorded() {
			let operationId: Digest | undefined;
			let decision: ReleaseActionResponse | undefined;
			for await (const event of ports.journal.read(stream)) {
				const data = event.data;
				if (
					event.tenant !== ctx.tenant ||
					event.streamId !== stream ||
					event.v !== 1 ||
					!isJsonObject(data)
				)
					return denied("UNAVAILABLE");
				if (data.requestDigest !== requestDigest) return denied("CONFLICT");
				if (!operationId) {
					if (event.seq !== 1 || event.type !== "release.CommandClaimed")
						return denied("UNAVAILABLE");
					const id = isText(data.operationId) && parseDigest(data.operationId);
					if (!id) return denied("UNAVAILABLE");
					operationId = id;
				} else {
					if (
						event.seq !== 2 ||
						event.type !== "release.CommandDecided" ||
						decision ||
						data.operationId !== operationId
					)
						return denied("UNAVAILABLE");
					const value = parseReleaseActionResponse(data.response);
					if (!value || value.decision === "inspected")
						return denied("UNAVAILABLE");
					if (value.decision === "accepted" || value.decision === "uncertain") {
						if (
							value.operationId !== operationId ||
							value.app !== request.app ||
							value.subjectId !== request.subjectId
						)
							return denied("UNAVAILABLE");
						decision = response(
							value.reason,
							value.observedAt,
							request,
							operationId,
							value.evidenceRefs,
						);
					} else decision = response(value.reason, value.observedAt);
				}
			}
			return (
				decision ??
				(operationId
					? response("UNKNOWN_OUTCOME", ctx.now(), request, operationId)
					: undefined)
			);
		}
		const previous = await recorded();
		if (previous) return previous;
		const subject = structuredClone(await ports.current(request, ctx));
		if (!subject) return denied("NOT_FOUND");
		const reason = guard(request, subject, ctx);
		if (reason) return denied(reason);
		const issueBeforeClaim = await checkProposal(request, subject, ctx);
		if (issueBeforeClaim) return denied(issueBeforeClaim);
		if (ctx.signal?.aborted || ctx.now() >= subject.expiresAt)
			return denied("REVOKED");
		const operationId = releaseOperationId({
			plan: subject,
			targetId: subject.targetId,
			stepId: subject.stepId,
			action:
				request.verb === "execute" ||
				request.verb === "recover" ||
				request.verb === "retry"
					? (subject.operation ?? request.verb)
					: request.verb,
		});
		const options = { tenant: ctx.tenant, actor: ctx.principal };
		try {
			const receipt = await ports.journal.append(
				stream,
				[
					{
						type: "release.CommandClaimed",
						data: { requestDigest, operationId },
					},
				],
				{ ...options, expectedSeq: 0 },
			);
			if (receipt.appended.length !== 1)
				return (await recorded()) ?? denied("UNAVAILABLE");
		} catch {
			return (await recorded()) ?? denied("UNAVAILABLE");
		}
		const command = { request, requestDigest, operationId, subject };
		const result = await call(request, subject, ctx, command).catch(() =>
			denied("UNAVAILABLE"),
		);
		try {
			const committed = await ports.journal.append(
				stream,
				[
					{
						type: "release.CommandDecided",
						data: { operationId, requestDigest, response: toJsonValue(result) },
					},
				],
				{ ...options, expectedSeq: 1 },
			);
			if (committed.appended.length === 1) return result;
		} catch {
			return (
				(await recorded().catch(() => undefined)) ??
				response("UNKNOWN_OUTCOME", ctx.now(), request, operationId)
			);
		}
		return response("UNKNOWN_OUTCOME", ctx.now(), request, operationId);
	}
	async function dispatch(
		input: ReleaseActionRequest,
		context: CdContext,
	): Promise<ReleaseActionResponse> {
		const at = context.now();
		try {
			const request = parseReleaseActionRequest(input);
			if (!request) return response("INVALID_REQUEST", at);
			const ctx = Object.freeze({
				...context,
				principal: structuredClone(context.principal),
			});
			if (!ctx.tenant || !ctx.principal.id)
				return response("UNAUTHENTICATED", at);
			if (!(await permitted(request, ctx))) return response("DENIED", at);
			if (request.verb === "inspect-source") {
				const subject = structuredClone(await ports.current(request, ctx));
				if (!subject) return response("NOT_FOUND", at);
				const reason = guard(request, subject, ctx);
				return reason
					? response(reason, at)
					: await call(request, subject, ctx);
			}
			const stream = `cd-release-command-${digestOf([ctx.tenant, request.idempotencyKey])}`;
			const digest = digestOf([
				ctx.tenant,
				chain(ctx.principal).map(principalKey),
				request,
			]);
			const pending = active.get(stream);
			if (pending)
				return pending.digest === digest
					? structuredClone(await pending.result)
					: response("CONFLICT", at);
			const result = run(request, ctx, stream, digest);
			active.set(stream, { digest, result });
			try {
				return await result;
			} finally {
				active.delete(stream);
			}
		} catch {
			return response("UNAVAILABLE", at);
		}
	}
	return { dispatch, preview };
}

export type ReleaseActionService = Pick<
	ReturnType<typeof createReleaseActionService>,
	"dispatch"
>;
type HttpError =
	| "INVALID_REQUEST"
	| "UNAUTHENTICATED"
	| "DENIED"
	| "NOT_FOUND"
	| "THROTTLED"
	| "UNAVAILABLE"
	| "METHOD_NOT_ALLOWED"
	| "PAYLOAD_TOO_LARGE"
	| "UNSUPPORTED_MEDIA_TYPE";

function wire(value: ReleaseActionResponse): FeedResponse {
	return {
		status: RELEASE_ACTION_REASONS[value.reason][0],
		headers: {
			"content-type": "application/json; charset=utf-8",
			"cache-control": "no-store",
			...(value.reason === "METHOD_NOT_ALLOWED"
				? { allow: "POST" }
				: undefined),
		},
		body: new TextEncoder().encode(JSON.stringify(value)),
	};
}

export function createReleaseActionEndpoint(
	service: ReleaseActionService,
	now = Date.now,
) {
	const error = (reason: HttpError) => wire(response(reason, now()));
	async function invoke(
		verb: string,
		body: Uint8Array,
		ctx: CdContext,
	): Promise<FeedResponse> {
		if (body.byteLength > 65536) return error("PAYLOAD_TOO_LARGE");
		if (ctx.signal?.aborted) return error("UNAVAILABLE");
		let request: ParsedReleaseActionRequest;
		try {
			const parsed = parseReleaseActionRequest(
				parseBudgetPolicyDocumentJson(
					new TextDecoder("utf8", { fatal: true }).decode(body),
				),
			);
			if (!parsed || parsed.verb !== verb) return error("INVALID_REQUEST");
			request = parsed;
		} catch {
			return error("INVALID_REQUEST");
		}
		try {
			const value = parseReleaseActionResponse(
				await service.dispatch(request, ctx),
			);
			if (
				!value ||
				(value.app &&
					(value.app !== request.app || value.subjectId !== request.subjectId))
			)
				return error("UNAVAILABLE");
			return wire(value);
		} catch {
			return error("UNAVAILABLE");
		}
	}
	return {
		invoke,
		error,
		openapi: () => releaseActionOpenApi(RELEASE_ACTION_REASONS),
	};
}

export function createReleaseActionHandler(
	service: ReleaseActionService,
	authenticate: (
		request: FeedRequest,
		signal: AbortSignal,
	) => Promise<CdContext | undefined>,
	now = Date.now,
) {
	const endpoint = createReleaseActionEndpoint(service, now);
	return async (
		request: FeedRequest,
		signal: AbortSignal,
	): Promise<FeedResponse | undefined> => {
		const route = /^\/v1\/cd\/actions\/([a-z-]+)$/u.exec(request.path);
		if (!route?.[1] || request.method !== "POST") return;
		if (
			!/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(
				request.headers["content-type"] ?? "",
			)
		)
			return endpoint.error("UNSUPPORTED_MEDIA_TYPE");
		if (request.body.byteLength > 65536)
			return endpoint.error("PAYLOAD_TOO_LARGE");
		const ctx = await authenticate(request, signal).catch(() => undefined);
		if (!ctx) return endpoint.error("UNAUTHENTICATED");
		const combined = ctx.signal
			? AbortSignal.any([ctx.signal, signal])
			: signal;
		return endpoint.invoke(route[1], request.body, {
			...ctx,
			signal: combined,
		});
	};
}
