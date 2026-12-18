import type {
	ActorLeaseHost,
	EventEnvelope,
	EventStore,
	PrincipalRef,
} from "@hobo/core";
import { emit } from "@hobo/core";
import {
	CLOUD_EVENTS,
	type DeploymentTransitionData,
	deploymentDeployed,
	deploymentReopened,
	deploymentTransitionCompleted,
	deploymentTransitionStarted,
} from "../events.js";
import type { CredentialBroker, Executor } from "../executor/executor.js";
import type { DeploymentPlan, ResourcePlan } from "../plan-types.js";
import { currentFenceToken } from "../store/index.js";
import { type CompensationResult, runCompensation } from "./compensation.js";
import {
	deploymentPlanHash,
	foldDeploymentTransition,
	newTransitionId,
	transitionResourceNames,
} from "./deployment-transition.js";
import {
	type BlockedProviderMove,
	blockedProviderMove,
	changedSinceLastDeployed,
	currentEpochStart,
	type DeploymentChangeSet,
	type DeploymentMode,
	desiredSpecHash,
	orphansToPrune,
	planDeploymentChanges,
	recordedResources,
} from "./desired-state.js";
import { readDeploymentHistory } from "./history-scope.js";
import {
	type PendingResourceOperation,
	pendingOrchestrationBarriers,
} from "./pending-operations.js";
import {
	destroyResource,
	foldResourceActor,
	hasUnresolvedReconciliation,
	isConverged,
	type ReconcileContext,
	type ResourceActorDeps,
	type ResourceActorSnapshot,
	type ResourceActorState,
	reconcileResource,
} from "./resource-actor.js";

export interface OrchestratorDeps {
	store: EventStore;
	actorHost: ActorLeaseHost;
	executor: Executor;
	broker: CredentialBroker;
	verifyResume?: ResourceActorDeps["verifyResume"];
}

export interface OrchestratorContext {
	tenant: string;
	actor: PrincipalRef;
	correlationId?: string;
	noGoThresholdResources?: ReadonlySet<string>;
	mode?: DeploymentMode;
}

export type OrchestratorStatus =
	| "deployed"
	| "rolled-back"
	| "needs-human"
	| "waiting";

export interface OrchestratorResult {
	status: OrchestratorStatus;
	deploymentId: string;
	provisioned: string[];
	destroyed: string[];
	events: EventEnvelope[];
	compensation?: CompensationResult;
	changes: DeploymentChangeSet;
	pruned: string[];
	unprunable: string[];
	blockedProviderMoves?: readonly BlockedProviderMove[];

	pendingOperations?: readonly PendingResourceOperation[];
	transitionBlock?: {
		readonly reason:
			| "transition-plan-mismatch"
			| "rollback-unverified"
			| "prune-not-converged"
			| "prune-target-changed";
	};
}

function streamId(deploymentId: string): string {
	return `deployment:${deploymentId}`;
}

function resourceSnapshots(
	events: EventEnvelope[],
	plan: DeploymentPlan,
	deploymentId: string,
): Map<string, ResourceActorSnapshot> {
	const snapshots = new Map<string, ResourceActorSnapshot>();
	for (const resource of plan.resources)
		snapshots.set(
			resource.name,
			foldResourceActor(events, { ...resource, deploymentId }),
		);
	return snapshots;
}

function resourceStates(
	events: EventEnvelope[],
	plan: DeploymentPlan,
	deploymentId: string,
): Map<string, ResourceActorState> {
	const states = new Map<string, ResourceActorState>();
	for (const [name, snapshot] of resourceSnapshots(events, plan, deploymentId))
		states.set(name, snapshot.state);
	return states;
}

function depsProvisioned(
	resource: ResourcePlan,
	snapshots: Map<string, ResourceActorSnapshot>,
	resources: Map<string, ResourcePlan>,
): boolean {
	return resource.deps.every((dep) => {
		const snapshot = snapshots.get(dep);
		const desired = resources.get(dep);
		return (
			snapshot !== undefined &&
			desired !== undefined &&
			isConverged(snapshot, desired)
		);
	});
}

export async function runOrchestrator(
	deps: OrchestratorDeps,
	plan: DeploymentPlan,
	deploymentId: string,
	ctx: OrchestratorContext,
): Promise<OrchestratorResult> {
	plan = structuredClone(plan);
	transitionResourceNames(plan);
	const stream = streamId(deploymentId);
	const actorDeps: ResourceActorDeps = {
		store: deps.store,
		actorHost: deps.actorHost,
		executor: deps.executor,
		broker: deps.broker,
	};
	if (deps.verifyResume !== undefined)
		actorDeps.verifyResume = deps.verifyResume;
	const reconcileCtx: ReconcileContext = {
		deploymentId,
		tenant: ctx.tenant,
		actor: ctx.actor,
		...(ctx.correlationId !== undefined
			? { correlationId: ctx.correlationId }
			: undefined),
		...(ctx.noGoThresholdResources !== undefined
			? { noGoThresholdResources: ctx.noGoThresholdResources }
			: undefined),
	};

	let progressed = true;
	let triggeringFailure: { resourceId: string; reason: string } | null = null;
	const mode = ctx.mode ?? "incremental";
	const readHistory = () =>
		readDeploymentHistory(deps.store, deploymentId, ctx.tenant);
	let initialEvents = await readHistory();
	const epochStart = currentEpochStart(initialEvents);
	const changes = planDeploymentChanges(plan, initialEvents, mode);
	const planHash = deploymentPlanHash(plan);
	const blockedTransition = (
		history: EventEnvelope[],
		reason: NonNullable<OrchestratorResult["transitionBlock"]>["reason"],
	): OrchestratorResult => {
		const states = resourceStates(history, plan, deploymentId);
		return {
			status: "needs-human",
			deploymentId,
			provisioned: provisionedList(states),
			destroyed: destroyedList(states),
			events: history,
			changes,
			pruned: [],
			unprunable: [],
			transitionBlock: { reason },
		};
	};
	let transitionState = foldDeploymentTransition(initialEvents);
	if (
		transitionState.status === "active" &&
		transitionState.transition.kind === "rollback"
	) {
		if (transitionState.transition.planHash !== planHash)
			return blockedTransition(initialEvents, "transition-plan-mismatch");
		const compensation = await runCompensation(
			actorDeps,
			plan,
			deploymentId,
			{
				resourceId: transitionState.transition.triggerResource ?? "",
				reason: transitionState.transition.reason ?? "",
			},
			{ tenant: ctx.tenant, actor: ctx.actor },
		);
		const states = resourceStates(compensation.events, plan, deploymentId);
		return {
			status: compensation.status,
			deploymentId,
			provisioned: provisionedList(states),
			destroyed: destroyedList(states),
			events: compensation.events,
			compensation,
			changes,
			pruned: [],
			unprunable: [],
		};
	}
	if (transitionState.status === "closed") {
		if (
			hasUnresolvedReconciliation(initialEvents) ||
			[...recordedResources(initialEvents).values()].some(
				(resource) =>
					resource.state === "Provisioned" ||
					resource.state === "Provisioning" ||
					resource.state === "Destroying" ||
					(resource.state === "Failed" &&
						(resource.hasProvisionedBaseline === true ||
							resource.specHash !== undefined)),
			)
		)
			return blockedTransition(initialEvents, "rollback-unverified");
		const fenceToken = currentFenceToken(deps.store, stream);
		await emit(
			deps.store,
			stream,
			[
				deploymentReopened({
					deploymentId,
					rollbackEventId: transitionState.rollbackEventId,
					planHash,
					resources: plan.resources.map((resource) => ({
						resourceId: resource.name,
						specHash: desiredSpecHash(resource),
					})),
				}),
			],
			{
				expectedSeq: initialEvents.at(-1)?.seq ?? 0,
				actor: ctx.actor,
				tenant: ctx.tenant,
				...(fenceToken !== undefined ? { fenceToken } : undefined),
				...(ctx.correlationId !== undefined
					? { correlationId: ctx.correlationId }
					: undefined),
			},
		);
		initialEvents = await readHistory();
		transitionState = foldDeploymentTransition(initialEvents);
		if (
			transitionState.status !== "open" ||
			transitionState.reopenedPlanHash !== planHash ||
			transitionState.reopenedResources?.size !== plan.resources.length ||
			plan.resources.some(
				(resource) =>
					transitionState.status !== "open" ||
					transitionState.reopenedResources?.get(resource.name) !==
						desiredSpecHash(resource),
			)
		)
			throw new Error("deployment reopening could not be confirmed");
	}
	if (
		(transitionState.status === "active" &&
			(transitionState.transition.kind !== "prune" ||
				mode !== "complete" ||
				transitionState.transition.planHash !== planHash)) ||
		(transitionState.status === "open" &&
			transitionState.reopenedPlanHash !== undefined &&
			transitionState.reopenedPlanHash !== planHash)
	)
		return blockedTransition(initialEvents, "transition-plan-mismatch");
	if (transitionState.status === "active") {
		const snapshots = resourceSnapshots(initialEvents, plan, deploymentId);
		if (
			!plan.resources.every((resource) => {
				const snapshot = snapshots.get(resource.name);
				return snapshot !== undefined && isConverged(snapshot, resource);
			})
		)
			return blockedTransition(initialEvents, "prune-not-converged");
		progressed = false;
	}
	const pendingResult = async (
		history: EventEnvelope[],
		pruned: string[] = [],
		unprunable: string[] = [],
	): Promise<OrchestratorResult | undefined> => {
		const pendingOperations = await pendingOrchestrationBarriers(
			history,
			plan,
			{
				deploymentId,
				tenant: ctx.tenant,
				executor: deps.executor,
				verifyResume: deps.verifyResume,
			},
		);
		if (pendingOperations.length === 0) return undefined;
		const states = resourceStates(history, plan, deploymentId);
		return {
			status: "needs-human",
			deploymentId,
			provisioned: provisionedList(states),
			destroyed: destroyedList(states),
			events: history,
			changes,
			pruned,
			unprunable,
			pendingOperations,
		};
	};
	const startPrune = async (
		history: EventEnvelope[],
		targets: readonly string[],
	) => {
		const transition: DeploymentTransitionData = {
			deploymentId,
			transitionId: newTransitionId(history),
			kind: "prune",
			planHash,
			resourceIds: [...targets].sort(),
		};
		const fenceToken = currentFenceToken(deps.store, stream);
		await emit(deps.store, stream, [deploymentTransitionStarted(transition)], {
			expectedSeq: history.at(-1)?.seq ?? 0,
			actor: ctx.actor,
			tenant: ctx.tenant,
			...(fenceToken !== undefined ? { fenceToken } : undefined),
			...(ctx.correlationId !== undefined
				? { correlationId: ctx.correlationId }
				: undefined),
		});
		const after = await readHistory();
		const confirmed = foldDeploymentTransition(after);
		if (
			confirmed.status !== "active" ||
			JSON.stringify(confirmed.transition) !== JSON.stringify(transition)
		)
			throw new Error("prune transition start could not be confirmed");
		return { events: after, state: confirmed };
	};
	let initialPending = await pendingResult(initialEvents);
	const recoveredPruned: string[] = [];
	if (initialPending !== undefined) {
		const [only] = initialPending.pendingOperations ?? [];
		const previous =
			only === undefined
				? undefined
				: recordedResources(initialEvents).get(only.resourceId);
		const known = [...recordedResources(initialEvents).values()];
		const liveDependentsAbsent =
			only !== undefined &&
			known.every(
				(item) =>
					item.resourceId === only.resourceId ||
					item.state === "Destroyed" ||
					(item.plan !== undefined &&
						!item.plan.deps.includes(only.resourceId)),
			);
		if (
			mode === "complete" &&
			!hasUnresolvedReconciliation(initialEvents) &&
			initialPending.pendingOperations?.length === 1 &&
			only?.operation === "destroy" &&
			only.reason === "removed-from-plan" &&
			previous?.plan !== undefined &&
			deps.verifyResume !== undefined &&
			liveDependentsAbsent &&
			!plan.resources.some((resource) =>
				resource.deps.includes(only.resourceId),
			)
		) {
			if (transitionState.status === "open") {
				const snapshots = resourceSnapshots(initialEvents, plan, deploymentId);
				const orphans = orphansToPrune(plan, initialEvents);
				if (
					!plan.resources.every((resource) => {
						const snapshot = snapshots.get(resource.name);
						return snapshot !== undefined && isConverged(snapshot, resource);
					}) ||
					orphans.unknown.length > 0 ||
					orphans.ordered.length > 256 ||
					!orphans.ordered.some((resource) => resource.name === only.resourceId)
				)
					return initialPending;
				const started = await startPrune(
					initialEvents,
					orphans.ordered.map((resource) => resource.name),
				);
				initialEvents = started.events;
				transitionState = started.state;
				progressed = false;
			} else if (
				transitionState.status !== "active" ||
				transitionState.transition.kind !== "prune" ||
				!transitionState.transition.resourceIds.includes(only.resourceId)
			)
				return initialPending;
			const resumed = await destroyResource(
				actorDeps,
				{ ...previous.plan, deploymentId },
				reconcileCtx,
			);
			initialEvents = await readHistory();
			if (resumed.kind === "failed") {
				const state = resourceStates(initialEvents, plan, deploymentId);
				return {
					status: "needs-human",
					deploymentId,
					provisioned: provisionedList(state),
					destroyed: destroyedList(state),
					events: initialEvents,
					changes,
					pruned: [],
					unprunable: [only.resourceId],
					pendingOperations: initialPending.pendingOperations,
				};
			}
			if (resumed.kind === "destroyed") recoveredPruned.push(only.resourceId);
			initialPending = await pendingResult(initialEvents, recoveredPruned);
		}
		if (initialPending !== undefined) return initialPending;
	}
	const recorded = recordedResources(initialEvents);
	const blockedProviderMoves = plan.resources.flatMap((resource) => {
		const blocked = blockedProviderMove(recorded.get(resource.name), resource);
		return blocked === undefined ? [] : [blocked];
	});
	if (blockedProviderMoves.length > 0) {
		const states = resourceStates(initialEvents, plan, deploymentId);
		return {
			status: "needs-human",
			deploymentId,
			provisioned: provisionedList(states),
			destroyed: destroyedList(states),
			events: initialEvents,
			changes,
			pruned: [],
			unprunable: [],
			blockedProviderMoves,
		};
	}
	const resources = new Map(
		plan.resources.map((resource) => [resource.name, resource]),
	);
	const attempted = new Set<string>();
	let lateBlocked: BlockedProviderMove | undefined;

	while (progressed) {
		progressed = false;
		const events = await readHistory();
		const pending = await pendingResult(events);
		if (pending !== undefined) return pending;
		const snapshots = resourceSnapshots(events, plan, deploymentId);
		const states = resourceStates(events, plan, deploymentId);
		if (hasUnresolvedReconciliation(events)) {
			return {
				status: "needs-human",
				deploymentId,
				provisioned: provisionedList(states),
				destroyed: destroyedList(states),
				events,
				changes,
				pruned: [],
				unprunable: [],
			};
		}

		const failed = events.find(
			(e) =>
				e.seq > epochStart &&
				e.type === CLOUD_EVENTS.ResourceFailed &&
				(e.data as { crossedNoGoThreshold?: boolean }).crossedNoGoThreshold,
		);
		if (failed) {
			const data = failed.data as { resourceId: string; reason: string };
			triggeringFailure = { resourceId: data.resourceId, reason: data.reason };
			break;
		}

		for (const resource of plan.resources) {
			const snapshot = snapshots.get(resource.name);
			if (snapshot && isConverged(snapshot, resource)) continue;
			if (snapshot?.state === "Destroying") continue;
			if (attempted.has(resource.name)) continue;
			if (!depsProvisioned(resource, snapshots, resources)) continue;
			attempted.add(resource.name);

			const outcome = await reconcileResource(
				actorDeps,
				{ ...resource, deploymentId },
				reconcileCtx,
			);
			progressed = true;
			if (outcome.kind === "blocked") {
				lateBlocked = outcome.move;
				break;
			}
			if (outcome.kind === "failed" && outcome.crossedNoGoThreshold) {
				triggeringFailure = {
					resourceId: resource.name,
					reason: outcome.reason,
				};
			}
			break;
		}

		if (triggeringFailure || lateBlocked) break;
	}

	let events = await readHistory();
	const pending = await pendingResult(events);
	if (pending !== undefined) return pending;
	let states = resourceStates(events, plan, deploymentId);
	if (lateBlocked)
		return {
			status: "needs-human",
			deploymentId,
			provisioned: provisionedList(states),
			destroyed: destroyedList(states),
			events,
			changes,
			pruned: [],
			unprunable: [],
			blockedProviderMoves: [lateBlocked],
		};

	if (triggeringFailure) {
		const beforeEpoch = initialEvents.filter(
			(event) => event.seq <= epochStart,
		);
		const previousStates = resourceStates(beforeEpoch, plan, deploymentId);
		if (
			[...previousStates.values()].some(
				(state) =>
					state === "Provisioned" ||
					state === "Updating" ||
					state === "Destroying" ||
					state === "Failed",
			)
		) {
			return {
				status: "needs-human",
				deploymentId,
				provisioned: provisionedList(states),
				destroyed: destroyedList(states),
				events,
				changes,
				pruned: [],
				unprunable: [],
			};
		}
		const compensation = await runCompensation(
			actorDeps,
			plan,
			deploymentId,
			triggeringFailure,
			{
				tenant: ctx.tenant,
				actor: ctx.actor,
				...(ctx.correlationId !== undefined
					? { correlationId: ctx.correlationId }
					: undefined),
			},
		);
		events = await readHistory();
		states = resourceStates(events, plan, deploymentId);
		return {
			status:
				compensation.status === "needs-human" ? "needs-human" : "rolled-back",
			deploymentId,
			provisioned: provisionedList(states),
			destroyed: destroyedList(states),
			events,
			compensation,
			changes,
			pruned: [],
			unprunable: [],
		};
	}

	const pruned: string[] = [...recoveredPruned];
	let unprunable: string[] = [];
	let pruneTransition: DeploymentTransitionData | undefined =
		transitionState.status === "active" &&
		transitionState.transition.kind === "prune"
			? transitionState.transition
			: undefined;
	const declaredConverged = () => {
		const snapshots = resourceSnapshots(events, plan, deploymentId);
		return plan.resources.every((resource) => {
			const snapshot = snapshots.get(resource.name);
			return snapshot !== undefined && isConverged(snapshot, resource);
		});
	};
	if (mode === "complete" && declaredConverged()) {
		const orphans = orphansToPrune(plan, events);
		unprunable = [...orphans.unknown];
		if (
			pruneTransition !== undefined &&
			[
				...orphans.ordered.map((resource) => resource.name),
				...orphans.unknown,
			].some((name) => !pruneTransition?.resourceIds.includes(name))
		)
			return blockedTransition(events, "prune-target-changed");
		if (
			pruneTransition === undefined &&
			orphans.ordered.length > 0 &&
			orphans.unknown.length === 0
		) {
			if (orphans.ordered.length > 256)
				return blockedTransition(events, "prune-target-changed");
			const started = await startPrune(
				events,
				orphans.ordered.map((resource) => resource.name),
			);
			events = started.events;
			pruneTransition = started.state.transition;
		}
		const blocked = new Set(
			plan.resources.flatMap((resource) => resource.deps),
		);
		const remaining = new Set(orphans.ordered.map((orphan) => orphan.name));
		if (orphans.unknown.length > 0)
			for (const orphan of orphans.ordered) blocked.add(orphan.name);
		for (const orphan of orphans.ordered) {
			events = await readHistory();
			const blockedByPending = await pendingResult(
				events,
				pruned,
				[...new Set([...unprunable, ...remaining])].sort(),
			);
			if (blockedByPending !== undefined) return blockedByPending;
			if (!declaredConverged()) {
				states = resourceStates(events, plan, deploymentId);
				return {
					status: "waiting",
					deploymentId,
					provisioned: provisionedList(states),
					destroyed: destroyedList(states),
					events,
					changes,
					pruned,
					unprunable,
				};
			}
			const hasLiveDependent = orphans.ordered.some(
				(other) =>
					remaining.has(other.name) && other.deps.includes(orphan.name),
			);
			if (blocked.has(orphan.name) || hasLiveDependent) {
				unprunable.push(orphan.name);
				for (const dependency of orphan.deps) blocked.add(dependency);
				continue;
			}
			const outcome = await destroyResource(
				actorDeps,
				{ ...orphan, deploymentId },
				reconcileCtx,
			);
			if (outcome.kind === "failed") {
				unprunable.push(orphan.name);
				if (outcome.snapshot.state === "ReconciliationRequired") {
					events = await readHistory();
					states = resourceStates(events, plan, deploymentId);
					return {
						status: "needs-human",
						deploymentId,
						provisioned: provisionedList(states),
						destroyed: destroyedList(states),
						events,
						changes,
						pruned,
						unprunable: [...unprunable].sort(),
					};
				}
				for (const dependency of orphan.deps) blocked.add(dependency);
				continue;
			}
			if (outcome.kind === "destroyed") pruned.push(orphan.name);
			remaining.delete(orphan.name);
		}
		if (pruned.length > 0) {
			events = await readHistory();
			states = resourceStates(events, plan, deploymentId);
		}
		if (
			pruneTransition !== undefined &&
			unprunable.length === 0 &&
			orphansToPrune(plan, events).ordered.length === 0 &&
			orphansToPrune(plan, events).unknown.length === 0
		) {
			const fenceToken = currentFenceToken(deps.store, stream);
			await emit(
				deps.store,
				stream,
				[deploymentTransitionCompleted(pruneTransition)],
				{
					expectedSeq: events.at(-1)?.seq ?? 0,
					actor: ctx.actor,
					tenant: ctx.tenant,
					...(fenceToken !== undefined ? { fenceToken } : undefined),
					...(ctx.correlationId !== undefined
						? { correlationId: ctx.correlationId }
						: undefined),
				},
			);
			events = await readHistory();
			if (foldDeploymentTransition(events).status !== "open")
				throw new Error("prune transition completion could not be confirmed");
		}
	}

	events = await readHistory();
	states = resourceStates(events, plan, deploymentId);
	const finalPending = await pendingResult(events, pruned, unprunable);
	if (finalPending !== undefined) return finalPending;
	const allProvisioned = declaredConverged() && unprunable.length === 0;
	if (allProvisioned && changedSinceLastDeployed(events)) {
		const lastSeq =
			events.length > 0 ? (events[events.length - 1] as EventEnvelope).seq : 0;
		const fenceToken = currentFenceToken(deps.store, stream);
		await emit(
			deps.store,
			stream,
			[
				deploymentDeployed({
					deploymentId,
					setId: `${deploymentId}-set`,
					resourceIds: plan.resources.map((r) => r.name).sort(),
				}),
			],
			{
				expectedSeq: lastSeq,
				actor: ctx.actor,
				tenant: ctx.tenant,
				...(fenceToken !== undefined ? { fenceToken } : undefined),
				...(ctx.correlationId !== undefined
					? { correlationId: ctx.correlationId }
					: undefined),
			},
		);
		events = await readHistory();
	}

	return {
		status: allProvisioned ? "deployed" : "waiting",
		deploymentId,
		provisioned: provisionedList(states),
		destroyed: destroyedList(states),
		events,
		changes,
		pruned,
		unprunable: [...unprunable].sort(),
	};
}

function provisionedList(states: Map<string, ResourceActorState>): string[] {
	return [...states.entries()]
		.filter(([, s]) => s === "Provisioned")
		.map(([id]) => id)
		.sort();
}

function destroyedList(states: Map<string, ResourceActorState>): string[] {
	return [...states.entries()]
		.filter(([, s]) => s === "Destroyed")
		.map(([id]) => id)
		.sort();
}
