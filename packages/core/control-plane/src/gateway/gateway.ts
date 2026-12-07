import { canonicalManifestHash, type HoboManifest } from "@hobo/bindles";
import { canonicalJson } from "@hobo/contracts";
import type {
	ActorLeaseHost,
	EventEnvelope,
	EventInput,
	EventStore,
	PrincipalRef,
} from "@hobo/core";
import { emit } from "@hobo/core";
import { isJsonObject, isJsonString } from "@hobo/core/json";
import type { JsonObject } from "@hobo/data-cqrs";
import {
	type Aggregate,
	AggregateInvariantError,
	defineAggregate,
} from "@hobo/data-cqrs";
import {
	deploymentPlanned,
	deploymentPlanRejected,
	deploymentRequested,
	matchDecided,
} from "../events.js";
import type { SharedHostingBudgetAuthority } from "../hosting-transition/budget-authority.js";
import {
	DeploymentHistoryScopeError,
	readDeploymentHistory,
} from "../orchestrator/history-scope.js";
import type {
	DeploymentPlan,
	MatchDecided,
	PlanRemediation,
} from "../plan-types.js";
import { manifestHostingPolicy } from "../planner/hosting-budget.js";
import type { PlanResult } from "../planner/plan.js";
import { type PlanConfig, plan } from "../planner/plan.js";
import type { PlannerRegistry } from "../registry/catalog.js";

// The Gateway (control-plane.md "Services"): command ingress. It authenticates
// the principal, authorizes against tenant + scope, turns a command into events,
// and serves read models. Commands are never stored — only past-tense facts are
// appended (control-plane.md "Command / event API surface"). Stateless.

export interface DeployCommand {
	deploymentId: string;
	bindle: HoboManifest;
	config?: {
		objective?: string;
		region?: string;
		budgetId?: string;
		unavailableProviders?: string[];
	};
}

export interface GatewayContext {
	tenant: string;
	actor: PrincipalRef;
	correlationId?: string;
}

export interface GatewayDeps {
	store: EventStore;
	actorHost: ActorLeaseHost;
	registry: PlannerRegistry;
	/** Trusted snapshot/quote resolution and durable shared-budget admission. */
	hostingBudgetAuthority?: SharedHostingBudgetAuthority;
}

export interface AuthzResult {
	allowed: boolean;
	reason?: string;
}

export class UnauthorizedCommandError extends Error {
	readonly code = "gateway.unauthorized";
	constructor(reason: string) {
		super(reason);
		this.name = "UnauthorizedCommandError";
	}
}

// Stubbed authorization (S2-01 scope): only attributable principals may issue
// deploy commands. Full tenant/scope enforcement is S3 (MCP auth).
export function authorize(actor: PrincipalRef): AuthzResult {
	if (
		!actor ||
		Object.prototype.toString.call(actor.id) !== "[object String]" ||
		actor.id.length === 0
	) {
		return { allowed: false, reason: "missing principal" };
	}
	if (actor.kind === "system") {
		return { allowed: false, reason: "system principals may not issue Deploy" };
	}
	return { allowed: true };
}

interface DeploymentState {
	requested: boolean;
}

const deploymentAggregate: Aggregate<
	DeploymentState,
	DeployCommand & { bindleHash: string; tenant: string }
> = defineAggregate<
	DeploymentState,
	DeployCommand & { bindleHash: string; tenant: string }
>({
	name: "deployment",
	initialState: { requested: false },
	evolve: (state, event) =>
		event.type === "deployment.Requested"
			? { requested: true }
			: event.type === "deployment.Planned" ||
					event.type === "deployment.PlanRejected"
				? { requested: false }
				: state,
	decide: (state, command, emitter) => {
		if (state.requested) {
			throw new AggregateInvariantError(
				`deployment ${command.deploymentId} already has a pending request`,
			);
		}
		const requested = deploymentRequested({
			deploymentId: command.deploymentId,
			bindleHash: command.bindleHash,
			tenant: command.tenant,
			config: command.config ?? {},
		});
		emitter.emit("deployment.Requested", requested.data as JsonObject);
	},
});

export interface DeployResultPlanned {
	status: "planned";
	streamId: string;
	deploymentId: string;
	seq: number;
	planHash: string;
	plan: DeploymentPlan;
	decisions: MatchDecided[];
	hostingReservationId?: string;
}

export interface DeployResultRejected {
	status: "rejected";
	streamId: string;
	deploymentId: string;
	seq: number;
	reason: string;
	remediations: PlanRemediation[];
}

export type DeployResult = DeployResultPlanned | DeployResultRejected;

export function deploymentStreamId(deploymentId: string): string {
	return `deployment:${deploymentId}`;
}

export async function deploy(
	deps: GatewayDeps,
	command: DeployCommand,
	context: GatewayContext,
): Promise<DeployResult> {
	const authz = authorize(context.actor);
	if (!authz.allowed) {
		throw new UnauthorizedCommandError(authz.reason ?? "unauthorized");
	}

	const streamId = deploymentStreamId(command.deploymentId);
	const bindleHash = canonicalManifestHash(command.bindle);
	let prior: EventEnvelope[];
	try {
		prior = await readDeploymentHistory(
			deps.store,
			command.deploymentId,
			context.tenant,
		);
	} catch (error) {
		if (error instanceof DeploymentHistoryScopeError)
			throw new UnauthorizedCommandError(
				"deployment history belongs to a different tenant or deployment",
			);
		throw error;
	}
	const original = prior.find((event) => event.type === "deployment.Requested");
	if (original && isJsonObject(original.data)) {
		if (original.data.tenant !== context.tenant)
			throw new UnauthorizedCommandError(
				"deployment belongs to a different tenant",
			);
		if (canonicalJson(original.actor) !== canonicalJson(context.actor))
			throw new UnauthorizedCommandError(
				"deployment belongs to a different principal",
			);
	}
	let latestIndex = -1;
	for (const [index, event] of prior.entries())
		if (event.type === "deployment.Requested") latestIndex = index;
	const latest = latestIndex < 0 ? undefined : prior[latestIndex];
	const latestCompleted =
		latestIndex >= 0 &&
		prior
			.slice(latestIndex + 1)
			.some(
				(event) =>
					event.type === "deployment.Planned" ||
					event.type === "deployment.PlanRejected",
			);
	const sameInput =
		latest !== undefined &&
		isJsonObject(latest.data) &&
		latest.data.bindleHash === bindleHash &&
		canonicalJson(latest.data.config ?? {}) ===
			canonicalJson(command.config ?? {});
	if (latest !== undefined && !sameInput && !latestCompleted)
		throw new AggregateInvariantError(
			"deployment is pending with different input; reconcile its recorded effects before retrying admission",
		);
	if (
		latest !== undefined &&
		!sameInput &&
		prior.some((event) => event.type === "hosting.BudgetReserved")
	)
		throw new AggregateInvariantError(
			"deployment ID was already bound to different input (a budgeted deployment changes through a hosting transition)",
		);
	if (latest !== undefined && sameInput) {
		const completed = prior
			.slice(latestIndex + 1)
			.reverse()
			.find(
				(event) =>
					event.type === "deployment.Planned" ||
					event.type === "deployment.PlanRejected",
			);
		if (completed && isJsonObject(completed.data)) {
			if (completed.type === "deployment.Planned") {
				const data = (
					completed as EventEnvelope<{ plan: DeploymentPlan; planHash: string }>
				).data;
				const decisions = prior
					.slice(latestIndex + 1)
					.filter((event) => event.type === "match.Decided")
					.map((event) => {
						return event.data as MatchDecided;
					});
				const reservation = prior
					.slice(latestIndex + 1)
					.find((event) => event.type === "hosting.BudgetReserved");
				const reservationId =
					reservation && isJsonObject(reservation.data)
						? reservation.data.reservationId
						: undefined;
				const replay: DeployResultPlanned = {
					status: "planned",
					streamId,
					deploymentId: command.deploymentId,
					seq: completed.seq,
					plan: data.plan,
					planHash: data.planHash,
					decisions,
				};
				if (isJsonString(reservationId))
					replay.hostingReservationId = reservationId;
				return replay;
			}
			const rejected = (
				completed as EventEnvelope<{
					reason: string;
					remediations: PlanRemediation[];
				}>
			).data;
			return {
				status: "rejected",
				streamId,
				deploymentId: command.deploymentId,
				seq: completed.seq,
				...rejected,
			};
		}
		throw new AggregateInvariantError(
			"deployment is pending; reconcile its recorded effects before retrying admission",
		);
	}

	const requested = await deploymentAggregate.execute(
		{ store: deps.store, actorHost: deps.actorHost },
		streamId,
		{ ...command, bindleHash, tenant: context.tenant },
		{
			tenant: context.tenant,
			actor: context.actor,
			...(context.correlationId !== undefined
				? { correlationId: context.correlationId }
				: undefined),
		},
	);

	const planConfig: PlanConfig = { deploymentId: command.deploymentId };
	if (command.config?.objective !== undefined)
		planConfig.objective = command.config.objective;
	if (command.config?.region !== undefined)
		planConfig.region = command.config.region;
	if (command.config?.unavailableProviders !== undefined)
		planConfig.unavailableProviders = command.config.unavailableProviders;

	let outcome: PlanResult;
	let hostingReservationId: string | undefined;
	const budgetId = command.config?.budgetId;
	if (budgetId !== undefined) {
		const authority = deps.hostingBudgetAuthority;
		if (!authority?.resolve || authority.persistence !== "durable-cas") {
			outcome = admissionRejected(
				command.deploymentId,
				"budget.authority-required",
				"budget-aware deployment requires a durable shared authority with trusted quote resolution",
			);
		} else {
			const input = await authority.resolve({
				budgetId,
				tenantId: context.tenant,
				bindle: command.bindle,
				objective:
					planConfig.objective ??
					manifestHostingPolicy(command.bindle).budgetPolicy?.objective ??
					"min-cost",
			});
			if (
				input.budget.budgetId !== budgetId ||
				input.budget.tenantId !== context.tenant
			)
				outcome = admissionRejected(
					command.deploymentId,
					"budget.scope-mismatch",
					"resolved budget belongs to a different requested scope or tenant",
				);
			else {
				planConfig.hostingBudget = input;
				outcome = plan(command.bindle, planConfig, deps.registry);
				if (outcome.ok && outcome.hostingCommitment) {
					const reservationId = `hosting:${context.tenant}:${command.deploymentId}`;
					const reserved = await authority.reserve({
						reservationId,
						planHash: outcome.planHash,
						commitment: outcome.hostingCommitment,
					});
					if (!reserved.ok)
						outcome = admissionRejected(
							command.deploymentId,
							"budget.reservation-denied",
							reserved.reason,
						);
					else hostingReservationId = reserved.reservationId;
				}
			}
		}
	} else outcome = plan(command.bindle, planConfig, deps.registry);

	const facts: EventInput[] = [];
	if (outcome.ok) {
		if (hostingReservationId && outcome.hostingCommitment)
			facts.push({
				type: "hosting.BudgetReserved",
				data: {
					deploymentId: command.deploymentId,
					reservationId: hostingReservationId,
					commitment: outcome.hostingCommitment,
				},
			});
		for (const decision of outcome.decisions)
			facts.push(matchDecided(decision));
		facts.push(
			deploymentPlanned({
				deploymentId: command.deploymentId,
				planHash: outcome.planHash,
				plan: outcome.plan,
			}),
		);
	} else {
		facts.push(
			deploymentPlanRejected({
				deploymentId: command.deploymentId,
				reason: outcome.reason,
				remediations: outcome.remediations,
			}),
		);
	}

	// The aggregate append fenced the stream (owner_epoch = lease fence); the
	// choreography fan-out below is the same logical writer, so it continues
	// under the same fencing token instead of bypassing the fence.
	const emitted = await emit(deps.store, streamId, facts, {
		expectedSeq: requested.seq,
		actor: context.actor,
		tenant: context.tenant,
		fenceToken: requested.fenceToken,
		...(context.correlationId !== undefined
			? { correlationId: context.correlationId }
			: undefined),
	});

	if (outcome.ok) {
		const result: DeployResultPlanned = {
			status: "planned",
			streamId,
			deploymentId: command.deploymentId,
			seq: emitted.seq,
			planHash: outcome.planHash,
			plan: outcome.plan,
			decisions: outcome.decisions,
		};
		if (hostingReservationId)
			result.hostingReservationId = hostingReservationId;
		return result;
	}
	return {
		status: "rejected",
		streamId,
		deploymentId: command.deploymentId,
		seq: emitted.seq,
		reason: outcome.reason,
		remediations: outcome.remediations,
	};
}

function admissionRejected(
	deploymentId: string,
	code: string,
	reason: string,
): PlanResult {
	return {
		ok: false,
		deploymentId,
		reason,
		remediations: [
			{
				resource: "*",
				code,
				requiredPort: "*",
				requiredFeatures: [],
				missing: [],
				remediation: reason,
			},
		],
	};
}
