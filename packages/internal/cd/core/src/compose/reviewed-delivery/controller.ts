import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ReleaseActionRequest } from "../../_generated/cue/release_actions/types.js";
import type {
	ReleaseAuthorization,
	ReleaseDispatch,
} from "../../authz/release.js";
import type {
	CampId,
	CdContext,
	Digest,
	ReconcilerId,
	ReconcilerLease,
} from "../../ports.js";
import {
	createPlanGeneration,
	planIdentity,
	type ReviewedPlan,
} from "../../promotion/release-plan.js";
import type { OperationRef } from "../../reconcile/release-operations.js";
import { createInProcessTransport } from "../../reconcile/transport.js";
import {
	createReleaseController,
	type ReleaseControllerPorts,
} from "../../rollout/release-controller.js";
import type {
	ReleaseActionIntent,
	ReleaseActionSubject,
} from "../../service/release-actions.js";
import type { ReleaseProposalReads } from "../../service/release-proposal.js";
import type { ReleaseReadSubject } from "../../service/release-views.js";
import {
	controllerAuthority,
	currentEvidence,
	deliveryGrants,
	deny,
} from "./authority.js";
import type {
	DeliveryActions,
	DeliveryDestination,
	DeliveryHost,
	DeliveryInput,
	DeliveryYard,
	ReviewedDelivery,
	ReviewedDeliveryPorts,
} from "./contracts.js";
import type { ReleaseCutover } from "./cutover.js";
import { cutover } from "./gate.js";
import { validateDeliveryGraph } from "./graph.js";
import { reviewed, reviewStream, unavailable } from "./journal.js";
import {
	priced,
	type Review,
	report,
	review,
	same,
	scoped,
	select,
} from "./review.js";

type HostedStep = ReviewedPlan["assignments"][number];
function dispatchAction(step: HostedStep) {
	return step.operation === "restore" ? "recover" : "execute";
}
function validCamp(value: string, step: HostedStep): value is CampId {
	return value === step.target.campId && !!value;
}
function controllerId(value: string): value is ReconcilerId {
	return value === "cd-release-controller";
}

export function createReviewedDelivery<
	Input extends DeliveryInput,
	Destination extends DeliveryDestination,
	Yard extends DeliveryYard = DeliveryYard,
>(
	options: ReviewedDeliveryPorts<Input, Destination, Yard>,
): ReviewedDelivery<Input, Destination, Yard> {
	const { tenant, inventory, yard } = options;
	const granted = deliveryGrants(options.granted);
	const initialRows = structuredClone(options.initial);
	validateDeliveryGraph(tenant, initialRows, options.graph);
	let host: DeliveryHost | undefined;
	let gate: ReleaseCutover | undefined;
	const backend = () => host ?? unavailable();

	async function read(ctx: CdContext) {
		if (ctx.tenant !== tenant || ctx.signal?.aborted) return unavailable();
		const rows = structuredClone(await options.read());
		if (!rows || rows.length !== initialRows.length) return unavailable();

		validateDeliveryGraph(tenant, rows, options.graph);
		for (const row of rows) {
			const initial = initialRows.find((item) => item.stepId === row.stepId);
			if (
				!initial ||
				row.credentialRef !== initial.credentialRef ||
				!isDeepStrictEqual(row.target, initial.target)
			)
				return unavailable();
			await options.verify(row, initial, ctx);
		}
		return rows;
	}
	async function current(ctx: CdContext) {
		return review(options, backend(), await read(ctx), ctx);
	}
	const holderId = randomUUID();
	let advancing = false;
	const active = new WeakMap<
		CdContext,
		{ command: ReleaseActionIntent; leases: Map<string, ReconcilerLease> }
	>();
	const authority = () => controllerAuthority(backend(), granted, current);
	let leaseTransport: ReturnType<typeof createInProcessTransport> | undefined;
	const transport = () =>
		(leaseTransport ??= createInProcessTransport({
			...backend().cd.scope.base,
			desired: backend().cd.desired,
		}));
	async function live(ctx: CdContext) {
		const r = await current(ctx);
		const transaction = active.get(ctx);
		if (
			!transaction ||
			transaction.command.subject.planDigest !== r.plan.planDigest ||
			!priced(r, ctx) ||
			!(await createPlanGeneration(
				backend().store,
				tenant,
				r.plan.app,
			).accepted(r.plan))
		)
			return unavailable();
		return r;
	}
	async function admitted(r: Review, ctx: CdContext) {
		const transaction = active.get(ctx);
		return (
			!!transaction &&
			r.input.windowOpen &&
			r.input.rollbackHeld &&
			!!(await gate?.admitted(scoped(transaction.command, r), ctx))
		);
	}
	async function running(step: HostedStep, ctx: CdContext) {
		const r = select(await live(ctx), step.stepId);
		if (!isDeepStrictEqual(r.step, step) || !(await admitted(r, ctx)))
			return unavailable();
		return r;
	}
	async function holds(
		lease: ReconcilerLease,
		step: HostedStep,
		ctx: CdContext,
	) {
		const t = active.get(ctx);
		if (
			!t ||
			t.leases.get(step.target.campId) !== lease ||
			lease.expiresAtMs <= ctx.now() ||
			lease.campId !== step.target.campId
		)
			return false;
		await running(step, ctx);
		const renewal = await transport().renew(lease);
		return renewal.ok && renewal.value.fence === lease.fence;
	}
	async function authorized(
		request: ReleaseDispatch,
		ctx: CdContext,
		operation?: OperationRef,
	) {
		const t = active.get(ctx);
		const step = request.plan.assignments.find(
			(a) => a.stepId === request.stepId,
		);
		const lease = step && t?.leases.get(step.target.campId);
		if (
			!step ||
			!lease ||
			request.action !== (operation ? dispatchAction(step) : "execute") ||
			(operation &&
				(operation.fence !== lease.fence ||
					operation.requestDigest !== step.configDigest)) ||
			!(await holds(lease, step, ctx))
		)
			return unavailable();
		const selected = select(
			same(await current(ctx), request.plan),
			step.stepId,
		);
		if (operation && operation.operationId !== selected.operationId)
			return unavailable();
		const action = dispatchAction(selected.step);
		if (t?.command.request.verb !== action) return unavailable();
		return authority().authorize({ ...request, action }, ctx);
	}

	async function authorizeProvider(
		request: ReleaseDispatch,
		operation: OperationRef,
		ctx: CdContext,
	) {
		return authorized(request, ctx, operation);
	}
	const ports: Omit<
		ReleaseControllerPorts,
		"tenant" | "store" | "provider" | "observe"
	> = {
		async current(plan, ctx) {
			return !!same(await live(ctx), plan);
		},
		async dispatch(request, ctx) {
			return (await authorized(request, ctx)).allowed;
		},
		async inspect(step, ctx) {
			const r = select(await live(ctx), step.stepId);
			if (!isDeepStrictEqual(r.step, step)) return unavailable();
			const { input, compatibility } = r;
			return {
				originReleaseId: input.releaseId,
				windowOpen: await admitted(r, ctx),
				rollbackHeld: input.rollbackHeld,
				reservedMinor: input.quote.reservedMinor,
				compatibility,
			};
		},
		async lease(step, ctx) {
			await running(step, ctx);
			const t = active.get(ctx);
			const { campId } = step.target;
			const reconcilerId = "cd-release-controller";
			if (!t || !validCamp(campId, step) || !controllerId(reconcilerId))
				return unavailable();
			const existing = t.leases.get(campId);
			if (existing) {
				if (!(await holds(existing, step, ctx))) return unavailable();
				return existing;
			}
			const claimed = await transport().claim({
				reconcilerId,
				campId,
				holderId,
				ttlMs: 60000,
			});
			if (!claimed.ok) return unavailable();
			t.leases.set(campId, claimed.value);
			return claimed.value;
		},
		holds,
	};

	function bind(instance: DeliveryHost): DeliveryActions {
		if (
			host ||
			instance.ctx.tenant !== tenant ||
			instance.cd.scope.base.tenant !== tenant ||
			instance.cd.scope.base.store !== instance.store
		)
			return unavailable();
		host = instance;
		gate = cutover(
			instance,
			current,
			() => read(instance.ctx),
			options.verifyNormalized,
		);
		async function subject(ctx: CdContext): Promise<ReleaseActionSubject> {
			const r = await current(ctx);
			const history = await reviewed(instance, r.plan);
			const { plan, step } = r;
			return {
				tenant,
				app: plan.app,
				subjectId: plan.releaseId,
				version: history.version,
				generation: plan.generation,
				targetId: step.targetId,
				stepId: step.stepId,
				operation: step.operation,
				planDigest: plan.planDigest,
				expiresAt: plan.expiresAt,
				...(history.proposer ? { proposer: history.proposer } : undefined),
				state: "ready",
			};
		}
		async function check(command: ReleaseActionIntent, ctx: CdContext) {
			const r = await current(ctx);
			if (
				command.request.subjectId !== r.plan.releaseId ||
				command.request.app !== r.plan.app ||
				!("expectedVersion" in command.request) ||
				command.request.expectedVersion !== command.subject.version ||
				(command.request.verb === "propose"
					? command.request.params.targetId !== r.step.targetId
					: !("planDigest" in command.request.params) ||
						command.request.params.planDigest !== r.plan.planDigest) ||
				!isDeepStrictEqual(await subject(ctx), command.subject) ||
				command.subject.planDigest !== r.plan.planDigest
			)
				return unavailable();
			return r;
		}

		async function admission(command: ReleaseActionIntent, ctx: CdContext) {
			if (
				(command.request.verb !== "execute" &&
					command.request.verb !== "recover") ||
				active.has(ctx)
			)
				return deny("REVOKED");
			const r = await check(command, ctx);
			const { plan } = r;
			if (command.request.verb !== dispatchAction(r.step))
				return deny("REVOKED");
			if (
				!priced(r, ctx) ||
				(await reviewed(instance, plan)).decision !== "approved" ||
				!(await gate?.admitted(command, ctx))
			)
				return deny("APPROVAL_REQUIRED");
			const policy = authority();
			const decisions: Digest[] = [];
			for (const node of r.nodes) {
				const auth = await policy.authorize(
					{ ...node.reference, action: command.request.verb },
					ctx,
				);
				if (!auth.allowed) return deny(auth.reason);
				decisions.push(auth.decisionId);
			}

			const hasNative = r.nodes.some((n) => n.provider.native);
			const hasHosted = r.nodes.some((n) => n.provider.hosted);

			if (
				(hasHosted && !instance.hostedRelease) ||
				(hasNative && !instance.nativeRelease)
			)
				return deny("UNSUPPORTED");
			const generation = createPlanGeneration(instance.store, tenant, plan.app);
			const accepted = await generation.claim(plan, ctx);
			if (
				accepted.generation !== plan.generation + 1 ||
				(!accepted.accepted && !(await generation.accepted(plan)))
			)
				return deny("CONFLICT");

			return {
				ok: true as const,
				r,
				hasHosted,
				hasNative,
				evidence: [
					plan.planDigest,
					...r.nodes.map((n) => n.operationId),
					decisions.length === 1 && decisions[0]
						? decisions[0]
						: planIdentity(decisions),
				],
			};
		}
		const dispatch: DeliveryActions["controller"]["dispatch"] = async (
			command,
			ctx,
		) => {
			if (advancing) return deny("CONFLICT");
			const admitted = await admission(command, ctx);
			if (!admitted.ok) return admitted;
			const { r, hasHosted, hasNative, evidence } = admitted;
			const { plan } = r;
			const policies = new Map(
				r.nodes.map((n) => [n.step.stepId, n.policy] as const),
			);
			if (advancing) return deny("CONFLICT");
			advancing = true;
			const leases = new Map<string, ReconcilerLease>();
			active.set(ctx, { command, leases });
			try {
				const ordinary = hasHosted ? instance.hostedRelease?.(plan) : undefined;
				const hosted:
					| Pick<ReleaseControllerPorts, "provider" | "observe">
					| undefined = yard
					? {
							provider(step) {
								const node = select(r, step.stepId);
								if (!node.yard)
									return ordinary?.provider(step) ?? unavailable();

								return yard.provider(
									node.yard,
									node.key,
									{
										operationId: node.operationId,
										configDigest: step.configDigest,
									},
									async (ref, c) => {
										const approved = await authorizeProvider(
											{ ...node.reference, action: dispatchAction(node.step) },
											ref,
											c,
										);
										if (!approved.allowed) return unavailable();
										const { input } = select(
											same(await current(c), plan),
											step.stepId,
										);
										return !!(input.history || input.observation);
									},
								);
							},
							async observe(step, c) {
								const node = select(r, step.stepId);
								return node.yard
									? report(await running(step, c))
									: (ordinary?.observe(step, c) ?? unavailable());
							},
						}
					: ordinary;
				const result = hasNative
					? await instance.nativeRelease?.(
							{
								plan,
								policies,
								...(hosted
									? {
											hosted: {
												provider: hosted.provider,
												observe: hosted.observe,
												stepIds: r.nodes
													.filter((n) => n.provider.hosted || n.yard)
													.map((n) => n.step.stepId),
											},
										}
									: undefined),
							},
							ctx,
						)
					: hosted
						? await createReleaseController({
								...ports,
								...hosted,
								tenant,
								store: instance.store,
							}).advance(plan, policies, ctx)
						: undefined;
				if (!result) return deny("UNSUPPORTED");
				if (!result.ok) return result;
				const { steps } = result.value;
				if (steps.some((s) => s.status === "UNKNOWN_OUTCOME"))
					return deny("UNKNOWN_OUTCOME");
				if (steps.some((s) => s.required && s.status === "REVOKED"))
					return deny("REVOKED");
				if (
					steps.some((s) => s.required && s.status === "HEALTH_BREACH") ||
					!steps.some((s) => s.status === "PENDING" || s.status === "READY")
				)
					return deny("INSUFFICIENT_EVIDENCE");
				return {
					ok: true,
					pending: steps.some((step) => step.status === "PENDING"),

					value: evidence,
				};
			} finally {
				active.delete(ctx);
				try {
					await Promise.allSettled(
						Array.from(leases.values(), (lease) => transport().release(lease)),
					);
				} finally {
					advancing = false;
				}
			}
		};
		const proposals: ReleaseProposalReads | undefined = inventory
			? {
					async mayRead(expected, ctx) {
						return (
							expected.tenant === tenant &&
							ctx.tenant === tenant &&
							expected.version === 0 &&
							(await granted(
								tenant,
								expected.app,
								ctx.principal,
								"propose",
								ctx.now(),
							)) &&
							isDeepStrictEqual(await subject(ctx), expected)
						);
					},
					async snapshot(expected, ctx) {
						const state = await inventory(expected, ctx);
						if (!state || state.tenant !== tenant) return;
						const live = await current(ctx);
						if (
							live.plan.planDigest !== expected.planDigest ||
							state.stateVersion !== live.step.stateVersion ||
							state.observed.targetId !== live.step.targetId
						)
							return;
						const history = await reviewed(instance, live.plan);
						if (history.version !== expected.version || history.decision)
							return;
						return {
							current: live.inspect,
							pendingApprovals: 0,
							observed: state.observed,
							promotions: state.promotions,
						};
					},
					evidence: currentEvidence(current),
				}
			: undefined;
		return {
			...(proposals ? { proposals } : undefined),
			async current(request, ctx) {
				const result = await subject(ctx).catch(() => undefined);
				if (
					result?.app === request.app &&
					result.subjectId === request.subjectId
				)
					return result;
				return;
			},
			async authorize(request, expected, ctx) {
				const r = await current(ctx);
				const { decision, version } = await reviewed(instance, r.plan);
				if (
					expected.planDigest !== r.plan.planDigest ||
					expected.version !== version ||
					expected.app !== r.plan.app ||
					request.subjectId !== r.plan.releaseId ||
					decision === "rejected"
				)
					return { allowed: false, reason: "STALE_PLAN" };
				if (
					request.verb === "propose"
						? version === 0
						: request.verb === "approve" || request.verb === "reject"
							? version === 1
							: request.verb === dispatchAction(r.step) &&
								decision === "approved" &&
								priced(r, ctx)
				)
					return { allowed: true, reason: "AUTHORIZED" };
				return { allowed: false, reason: "APPROVAL_REQUIRED" };
			},
			async providerEvidence() {
				return { status: "unknown" };
			},
			decisions: {
				async review(command, ctx) {
					const r = await check(command, ctx);
					const verb = command.request.verb;
					if (verb !== "propose" && verb !== "approve" && verb !== "reject")
						return deny("REVOKED");
					const version = verb === "propose" ? 0 : 1;
					if (command.subject.version !== version) return deny("STALE_PLAN");
					const type =
						verb === "propose"
							? "release.PlanProposed"
							: verb === "approve"
								? "release.PlanApproved"
								: "release.PlanRejected";
					const evidence: Digest[] = [r.plan.planDigest, r.step.targetId];
					if (verb !== "reject") {
						const policy = authority();
						for (const node of r.nodes) {
							const input: ReleaseAuthorization = {
								...node.reference,
								action: verb,
								...(node.step.operation === "restore" && {
									purpose: "recover",
								}),
							};
							const auth = await policy.authorize(input, ctx);
							if (!auth.allowed) return deny(auth.reason);
							evidence.push(auth.decisionId);
						}
					} else if (
						!(await granted(
							tenant,
							r.plan.app,
							ctx.principal,
							"approve",
							ctx.now(),
						))
					)
						return deny("REVOKED");
					ctx.signal?.throwIfAborted();
					const saved = await instance.store.append(
						reviewStream(r.plan),
						[
							{
								type,
								data: {
									plan: r.plan,
									planDigest: r.plan.planDigest,
									releaseId: r.plan.releaseId,
									operationId: command.operationId,
									requestDigest: command.requestDigest,
								},
							},
						],
						{ actor: ctx.principal, tenant, expectedSeq: version },
					);
					return saved.appended.length === 1
						? { ok: true, value: evidence }
						: deny("CONFLICT");
				},
			},
			controller: {
				async admit(command, ctx) {
					const result = await admission(command, ctx);
					return result.ok ? { ok: true, value: result.evidence } : result;
				},
				dispatch,
			},
		};
	}
	return {
		bind,
		authority: ports,
		running,
		current,
		select,
		report,
		authorizeProvider,
		get cutover() {
			return gate ?? unavailable();
		},
		async reprice(request: ReleaseActionRequest, ctx: CdContext) {
			const r = await current(ctx);
			if (
				request.app !== r.plan.app ||
				request.subjectId !== r.plan.releaseId ||
				!priced(r, ctx)
			)
				return;
			const { planDigest, currency: reviewedCurrency, ceilingMinor } = r.plan;
			const { projectedMinor: costMinor, currency } = r.plan;
			return {
				planDigest,
				reviewedCurrency,
				ceilingMinor,
				costMinor,
				currency,
			};
		},
		async details(subject: ReleaseReadSubject, ctx: CdContext) {
			const r = await current(ctx).catch(() => undefined);
			if (
				!r ||
				subject.app !== r.plan.app ||
				subject.releaseId !== r.plan.releaseId ||
				(subject.planId && subject.planId !== r.plan.planDigest) ||
				(subject.operationId &&
					!r.nodes.some((n) => n.operationId === subject.operationId))
			)
				return;
			const history = await reviewed(backend(), r.plan);
			const action = dispatchAction(r.step);
			const available =
				history.decision === "approved" &&
				history.approver &&
				history.approver.id !== ctx.principal.id &&
				priced(r, ctx) &&
				(await createPlanGeneration(
					backend().store,
					tenant,
					r.plan.app,
				).current()) === r.plan.generation &&
				(await granted(tenant, r.plan.app, ctx.principal, action, ctx.now())) &&
				(await granted(
					tenant,
					r.plan.app,
					history.approver,
					"approve",
					ctx.now(),
				));
			return {
				nextActions: available ? [action] : [],
				assurance: (
					r.nodes.find((n) => n.operationId === subject.operationId) ?? r
				).step.assurance,
				pendingApprovals: history.version === 1 ? 1 : 0,
			};
		},
	};
}
