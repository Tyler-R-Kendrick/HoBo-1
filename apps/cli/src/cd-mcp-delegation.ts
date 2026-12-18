import { isDeepStrictEqual } from "node:util";
import {
	parseReleaseActionRequest,
	parseReleaseActionResponse,
} from "@hobo/cd-core/service";
import { parseBudgetPolicyDocumentJson } from "@hobo/core";
import type { CdAgentContext, CdAgentHost, CdReviewEvidence } from "@hobo/mcp";
import type { CdActionMount } from "@hobo/ui-control-api";
import { parseCdReleaseArguments } from "./cd-release-command.js";

export type CdDelegation = Pick<
	CdAgentContext,
	"tenant" | "principal" | "subject" | "app" | "camp" | "action" | "subjectId"
> &
	Readonly<{ sessionId: string; expiresAt: number }>;

export type CdMcpDelegation = Readonly<{
	actions: CdActionMount;
	resolve(context: CdAgentContext): Promise<CdDelegation | undefined>;
	review(
		grant: CdDelegation,
		signal: AbortSignal,
	): Promise<CdReviewEvidence | undefined>;
	authenticate(
		grant: CdDelegation,
		signal: AbortSignal,
	): Promise<string | undefined>;
	audit(
		event: Omit<CdDelegation, "expiresAt" | "subjectId"> &
			Readonly<{ reason: string }>,
	): void;
}>;

function delegated(context: CdAgentContext) {
	if (context.principal.kind !== "agent" || !context.principal.delegatedBy)
		return false;
	const seen = new Set<string>();
	for (
		let actor: typeof context.principal | undefined = context.principal;
		actor;
		actor = actor.delegatedBy
	) {
		const key = JSON.stringify([actor.kind, actor.id]);
		if (
			seen.size >= 16 ||
			seen.has(key) ||
			!actor.id.trim() ||
			actor.kind === "system"
		)
			return false;
		seen.add(key);
	}
	return true;
}

export function createCdAgentHost(d: CdMcpDelegation): CdAgentHost {
	const reviews = new WeakMap<CdAgentContext, CdReviewEvidence>();
	const grants = new WeakMap<CdAgentContext, CdDelegation>();
	async function authorized(context: CdAgentContext) {
		const {
			signal,
			tenant,
			subject,
			principal,
			app,
			camp,
			action,
			subjectId,
			now,
		} = context;
		if (signal.aborted || tenant !== d.actions.tenant || !delegated(context))
			return;
		const grant = await d.resolve(context);
		if (
			!grant ||
			grant.tenant !== tenant ||
			grant.subject !== subject ||
			grant.app !== app ||
			grant.camp !== camp ||
			grant.action !== action ||
			grant.subjectId !== subjectId ||
			!isDeepStrictEqual(grant.principal, principal) ||
			!Number.isSafeInteger(grant.expiresAt) ||
			grant.expiresAt <= now() ||
			!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/u.test(grant.sessionId) ||
			signal.aborted
		)
			return;
		const prior = grants.get(context);
		if (prior && !isDeepStrictEqual(prior, grant)) return;
		const snapshot = structuredClone({
			tenant,
			subject,
			principal,
			app,
			camp,
			action,
			subjectId,
			sessionId: grant.sessionId,
			expiresAt: grant.expiresAt,
		});
		grants.set(context, snapshot);
		return structuredClone(snapshot);
	}
	async function invoke(
		verb: CdAgentContext["action"],
		body: Uint8Array,
		context: CdAgentContext,
		previewOnly: boolean,
	) {
		const { actions } = d;
		const refused = () => actions.endpoint.error("DENIED");
		if (
			body.byteLength > 65536 ||
			verb !== context.action ||
			!grants.has(context)
		)
			return refused();
		const grant = await authorized(context);
		if (!grant) return refused();
		const { tenant, subject, principal, app, camp, action, sessionId } = grant;
		const audit = (reason: string) =>
			d.audit({
				tenant,
				subject,
				principal: structuredClone(principal),
				app,
				camp,
				action,
				sessionId,
				reason,
			});
		const lifetime = new AbortController();
		const signal = AbortSignal.any([context.signal, lifetime.signal]);
		try {
			const credential = await d.authenticate(structuredClone(grant), signal);
			if (
				!credential ||
				!/^Bearer [!-~]{1,8192}$/u.test(credential) ||
				!(await authorized(context))
			) {
				audit("DENIED");
				return refused();
			}
			const session = await actions.authenticate(
				{ kind: "bearer", value: credential },
				signal,
			);
			if (
				session?.kind !== "bearer" ||
				session.audience !== "cd-operator" ||
				session.tenant !== tenant ||
				!isDeepStrictEqual(session.principal, principal) ||
				!(await authorized(context))
			) {
				audit("DENIED");
				return refused();
			}
			if (verb === "propose") {
				const review = reviews.get(context);
				const request = parseReleaseActionRequest(
					parseBudgetPolicyDocumentJson(
						new TextDecoder("utf-8", { fatal: true }).decode(body),
					),
				);
				if (
					!review ||
					request?.verb !== "propose" ||
					request.app !== app ||
					request.subjectId !== grant.subjectId ||
					request.subjectId !== review.predecessor ||
					request.params.targetId !== review.targetId ||
					request.expectedVersion !== review.expectedVersion ||
					context.now() >= review.expiresAt
				)
					return refused();
				const previewScope = previewOnly
					? signal
					: AbortSignal.any([signal, AbortSignal.timeout(15000)]);
				const reader = previewOnly
					? session
					: await actions.authenticate(
							{ kind: "bearer", value: credential },
							previewScope,
						);
				if (
					reader?.kind !== "bearer" ||
					reader.tenant !== tenant ||
					reader.audience !== "cd-operator" ||
					!isDeepStrictEqual(reader.principal, principal)
				)
					return refused();
				const preview = await actions.endpoint.invoke(
					"preview-proposal",
					body,
					{ tenant, principal, now: context.now, signal: previewScope },
				);
				const receipt =
					preview.body instanceof Uint8Array && preview.body.length <= 65536
						? parseReleaseActionResponse(
								parseBudgetPolicyDocumentJson(
									new TextDecoder("utf-8", { fatal: true }).decode(
										preview.body,
									),
								),
							)
						: undefined;
				if (receipt?.decision === "denied") {
					audit(receipt.reason);
					return preview;
				}
				if (
					preview.status !== 200 ||
					receipt?.decision !== "inspected" ||
					receipt.app !== app ||
					receipt.subjectId !== request.subjectId ||
					receipt.evidenceRefs.length !== 6 ||
					(!previewOnly &&
						receipt.evidenceRefs[0] !== request.idempotencyKey) ||
					receipt.evidenceRefs[1] !== review.planDigest ||
					receipt.evidenceRefs[2] !== review.targetId ||
					!isDeepStrictEqual(
						await d.review(structuredClone(grant), signal),
						review,
					) ||
					context.now() >= review.expiresAt ||
					!(await authorized(context))
				) {
					audit("DENIED");
					return refused();
				}
				if (previewOnly) {
					audit(receipt.reason);
					return preview;
				}
			}
			if (previewOnly) return refused();
			const result = await actions.endpoint.invoke(verb, body, {
				tenant,
				principal,
				now: context.now,
				signal,
			});
			const decision =
				result.body instanceof Uint8Array && result.body.byteLength <= 65536
					? parseReleaseActionResponse(
							JSON.parse(
								new TextDecoder("utf-8", { fatal: true }).decode(result.body),
							),
						)
					: undefined;
			audit(decision?.reason ?? "UNAVAILABLE");
			return result;
		} finally {
			lifetime.abort();
		}
	}
	return {
		parse: (argv) => parseCdReleaseArguments(argv, true),
		async current(context) {
			const grant = await authorized(context);
			if (!grant) return;
			const review = await d.review(grant, context.signal);
			if (!review || !(await authorized(context))) return;
			reviews.set(context, structuredClone(review));
			return review;
		},
		invoke: (verb, body, context) => invoke(verb, body, context, false),
		preview: (body, context) => invoke("propose", body, context, true),
	};
}
