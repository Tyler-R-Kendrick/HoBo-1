import { isDeepStrictEqual } from "node:util";
import { create } from "@bufbuild/protobuf";
import {
	type CdContext,
	type Digest,
	type FeedRequest,
	ReasonRecordSchema,
} from "@hobo/cd-core";
import { parseDigest } from "@hobo/cd-core/artifacts";
import {
	createReleaseActionEndpoint,
	createReleaseActionService,
	RELEASE_ACTION_REASONS,
	type ReleaseActionPorts,
	type ReleaseActionResponse,
	type ReleaseReadAccess,
} from "@hobo/cd-core/service";
import {
	type CdActionMount,
	type CdOperatorSession,
	createActionListener,
} from "@hobo/ui-control-api";
import {
	createReleaseCapacity,
	type ReleaseCapacity,
	type ReleaseReprice,
	releaseWithinBudget,
} from "./cd-release-capacity.js";
import type { ReleaseCutover } from "./cd-release-cutover.js";
import type { CdRuntime } from "./cd-runtime.js";

type Credentials = Parameters<CdActionMount["authenticate"]>[0];
export type CdReleaseSession = CdOperatorSession &
	Readonly<{ apps: readonly string[]; authorityDigest?: Digest }>;
type OperatorAuthentication = (
	credentials: Credentials,
	signal: AbortSignal,
) => Promise<CdReleaseSession | undefined>;

export type CdReleaseOperators = Pick<
	CdActionMount,
	"origin" | "timeoutMs" | "requestsPerMinute"
> &
	Omit<ReleaseReadAccess, "authenticate"> &
	Readonly<{
		advanceReviewedRelease?: (ctx: CdContext) => Promise<void>;
		cutover?: ReleaseCutover;
		capacity?: ReleaseCapacity;
		reprice?: ReleaseReprice;
		authenticate: OperatorAuthentication;
		bind(runtime: CdRuntime): Omit<ReleaseActionPorts, "journal" | "tenant">;
	}>;

export type CdOperatorHost = Readonly<{
	administerRelease?: ReleaseCutover["administer"];
	actions?: CdActionMount;
	authenticateOperator?: OperatorAuthentication;
	handleOperatorAction?: ReturnType<typeof createActionListener>;
	drainOperatorActions?(): Promise<void>;
}>;

function readCredentials(request: FeedRequest): Credentials | undefined {
	const { authorization, cookie } = request.headers;
	if (cookie && !authorization) return { kind: "cookie", value: cookie };
	if (authorization && !cookie && /^Bearer [!-~]+$/iu.test(authorization))
		return { kind: "bearer", value: authorization };
	return;
}

function knownActor(session: CdReleaseSession) {
	const seen = new Set<string>();
	for (
		let actor: CdReleaseSession["principal"] | undefined = session.principal;
		actor;
		actor = actor.delegatedBy
	) {
		if (
			!["user", "agent", "service"].includes(actor.kind) ||
			!actor.id.trim() ||
			seen.size >= 16
		)
			return false;
		const key = JSON.stringify([actor.kind, actor.id]);
		if (seen.has(key)) return false;
		seen.add(key);
	}
	return seen.size > 0;
}

export function composeReleaseOperators(
	runtime: CdRuntime,
	operators: CdReleaseOperators,
): CdOperatorHost & Readonly<{ releaseReads: ReleaseReadAccess }> {
	const { config, ctx, store } = runtime;
	const { tenant } = config;
	const { now } = ctx;
	if (
		!store ||
		!tenant.trim() ||
		ctx.tenant !== tenant ||
		operators.cursorKey.type !== "secret" ||
		(operators.cursorKey.symmetricKeySize ?? 0) < 32
	)
		throw new Error(
			"A tenant journal and scoped release cursor key are required.",
		);
	const bindings = operators.bind(runtime);
	const ports = { ...bindings };
	let closing = false;
	const active = new Set<Promise<unknown>>();
	const activeRequests = new WeakSet<AbortSignal>();
	const sessions = new WeakMap<
		AbortSignal,
		() => Promise<CdReleaseSession | undefined>
	>();
	const authenticateOperator: OperatorAuthentication = async (
		credentials,
		signal,
	) => {
		if (closing || signal.aborted) return;
		const session = await operators.authenticate(credentials, signal);
		if (
			signal.aborted ||
			closing ||
			!session ||
			session.tenant !== tenant ||
			session.audience !== "cd-operator" ||
			session.kind !== credentials.kind ||
			!knownActor(session) ||
			(session.authorityDigest !== undefined &&
				!parseDigest(session.authorityDigest)) ||
			!session.apps.length ||
			!session.apps.every((app) => app.trim())
		)
			return;
		return {
			...session,
			principal: structuredClone(session.principal),
			apps: [...new Set(session.apps)].sort(),
		};
	};
	const releaseReads: ReleaseReadAccess = {
		cursorKey: operators.cursorKey,
		...(operators.details ? { details: operators.details } : undefined),
		...(operators.checkpoint
			? { checkpoint: operators.checkpoint }
			: undefined),
		...(operators.compactedThrough
			? { compactedThrough: operators.compactedThrough }
			: undefined),
		async authenticate(request, signal) {
			const credentials = readCredentials(request);
			if (!credentials) return;
			const session = await authenticateOperator(credentials, signal);
			if (!session) return;
			return {
				apps: session.apps,
				ctx: { tenant, principal: session.principal, now, signal },
			};
		},
	};
	const service = createReleaseActionService({
		...ports,
		controller: {
			async dispatch(command, context) {
				const { signal } = context;
				const refresh = signal && sessions.get(signal);
				if (
					!signal ||
					!refresh ||
					!(await operators.cutover?.admitted(command, context)) ||
					!(await refresh().catch(() => undefined)) ||
					signal.aborted ||
					context.now() >= command.subject.expiresAt
				)
					return {
						ok: false,
						reasons: [
							create(ReasonRecordSchema, {
								code: "REVOKED",
								message: "Release writer is on hold",
								remediation: "Check current cohort and worker authority",
							}),
						],
					};
				return bindings.controller.dispatch(command, context);
			},
		},
		async authorize(request, subject, context) {
			const decision = await bindings.authorize(request, subject, context);
			if (!decision.allowed) return decision;
			if (!(await releaseWithinBudget(request, context, operators.reprice)))
				return { allowed: false, reason: "APPROVAL_REQUIRED" };
			return decision;
		},
		tenant,
		journal: store,
		async role(principal, scope, context) {
			const signal = context.signal;
			if (!signal || signal.aborted || closing) return;
			const session = await sessions.get(signal)?.();
			if (
				!session?.apps.includes(scope.app) ||
				!isDeepStrictEqual(session.principal, context.principal)
			)
				return;
			if (
				scope.verb === "propose" &&
				principal.kind === "agent" &&
				!ports.proposals
			)
				return;
			return bindings.role(principal, scope, context);
		},
	});
	const capacity = operators.capacity ?? createReleaseCapacity();
	const endpoint = createReleaseActionEndpoint(capacity.wrap(service), now);
	const preview = createReleaseActionEndpoint(
		capacity.wrap({
			async dispatch(request, context) {
				const result = await service.preview(request, context);
				const reason = result.ok ? "INSPECTED" : result.reason;
				return {
					v: 1,
					decision: result.ok ? "inspected" : "denied",
					reason,
					observedAt: context.now(),
					remediation: RELEASE_ACTION_REASONS[reason][1],
					...(result.ok
						? { app: request.app, subjectId: request.subjectId }
						: undefined),
					evidenceRefs: result.ok
						? [
								result.command.idempotencyKey,
								result.context.planDigest,
								result.context.targetId,
								result.context.sourceDigest,
								result.context.policyVersion,
								result.context.predecessor,
							]
						: [],
				};
			},
		}),
		now,
	);
	const actions: CdActionMount = {
		tenant,
		now,
		...(operators.origin === undefined
			? undefined
			: { origin: operators.origin }),
		...(operators.timeoutMs === undefined
			? undefined
			: { timeoutMs: operators.timeoutMs }),
		...(operators.requestsPerMinute === undefined
			? undefined
			: { requestsPerMinute: operators.requestsPerMinute }),
		async authenticate(credentials, signal) {
			if (sessions.has(signal)) return;
			const snapshot = Object.freeze({ ...credentials });
			const session = await authenticateOperator(snapshot, signal);
			if (!session || sessions.has(signal)) return;
			const scope = structuredClone({
				apps: session.apps,
				principal: session.principal,
				authorityDigest: session.authorityDigest,
			});
			sessions.set(signal, async () => {
				const observed = await authenticateOperator(snapshot, signal);
				if (
					!observed ||
					observed.authorityDigest !== scope.authorityDigest ||
					!isDeepStrictEqual(observed.principal, scope.principal) ||
					!isDeepStrictEqual(observed.apps, scope.apps)
				)
					return;
				return observed;
			});
			signal.addEventListener("abort", () => sessions.delete(signal), {
				once: true,
			});
			return session;
		},
		endpoint: {
			...endpoint,
			async invoke(verb, body, context) {
				const signal = context.signal;
				if (closing || activeRequests.has(signal) || !sessions.has(signal))
					return endpoint.error("UNAUTHENTICATED");
				activeRequests.add(signal);
				const running = (
					verb === "preview-proposal"
						? preview.invoke("propose", body, context)
						: endpoint.invoke(verb, body, context)
				).then(async (result) => {
					if (
						result.status !== 200 &&
						result.status !== 202 &&
						result.status !== 409
					)
						return result;
					const refresh = sessions.get(signal);
					if (refresh && (await refresh().catch(() => undefined)))
						return result;
					if (verb === "inspect-source" || verb === "preview-proposal")
						return endpoint.error("UNAUTHENTICATED");
					const [status, remediation] = RELEASE_ACTION_REASONS.UNKNOWN_OUTCOME;
					const withheld: ReleaseActionResponse = {
						v: 1,
						decision: "uncertain",
						reason: "UNKNOWN_OUTCOME",
						remediation,
						observedAt: now(),
						evidenceRefs: [],
					};
					return {
						status,
						headers: result.headers,
						body: new TextEncoder().encode(JSON.stringify(withheld)),
					};
				});
				active.add(running);
				try {
					const result = await running;
					return result.status === 429
						? { ...result, headers: { ...result.headers, "retry-after": "1" } }
						: result;
				} finally {
					sessions.delete(signal);
					activeRequests.delete(signal);
					active.delete(running);
				}
			},
		},
	};
	return {
		...(operators.cutover
			? { administerRelease: operators.cutover.administer }
			: undefined),
		actions,
		authenticateOperator,
		releaseReads,
		handleOperatorAction: createActionListener(actions),
		async drainOperatorActions() {
			closing = true;
			await Promise.allSettled(active);
		},
	};
}
