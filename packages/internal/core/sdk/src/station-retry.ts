import type {
	MatchDecided,
	PlannerRegistry,
	PlanSuccess,
} from "@hobo/control-plane";
import {
	parseDeploymentObservation,
	parseIdentifier,
} from "./_generated/cue/sdk/parse.js";
import { type AccessContext, AccessDenied, digest } from "./resource-access.js";
import {
	type DeploymentFact,
	type DeploymentOperation,
	type ResourceCommandHost,
	requireStarted,
} from "./resource-commands.js";

type Review = {
	readonly deploymentId: string;
	readonly planHash: string;
	readonly hostingCommitment?: PlanSuccess["hostingCommitment"];
	readonly decisions: readonly Pick<
		MatchDecided,
		| "resource"
		| "winner"
		| "port"
		| "ranking"
		| "providerId"
		| "catalogContentHash"
	>[];
};
type Authority = {
	readonly registry: Pick<PlannerRegistry, "catalogHash" | "definitions">;
	readonly scope: Omit<AccessContext["scope"], "resource">;
};
type Permit<R> = (
	review: R,
	action: "apply" | "inspect" | "stop" | "retire" | "abort",
	attempt: string,
	expected: string | null,
) => Promise<boolean>;
type Controller<R> = Pick<AccessContext, "actor"> & {
	readonly store: Pick<AccessContext["store"], "read" | "append">;
	authorize: Permit<R>;
};
type Progress = {
	readonly attempt: string;
	readonly sequence: number;
	readonly publicationRecorded: boolean;
	readonly cleanupRecorded: boolean;
	readonly resources: readonly {
		readonly id: string;
		readonly state: string;
	}[];
};
type Release<A, R, C> = {
	planCompose(source: string, authority: A): R;
	readReleaseProgress(
		controller: C,
		source: string,
		authority: A,
		generation: string,
	): Promise<Progress>;
	reconcileRelease(
		controller: C,
		source: string,
		authority: A,
		approval: {
			planHash: string;
			generation: string;
			expectedPublication: string | null;
		},
		action: "apply",
	): Promise<string>;
};

export function stationCondition(
	progress: Progress,
	attempt: string,
	active: string | null,
	expectedPublication: string | null,
	condition: DeploymentFact["condition"],
) {
	const published =
		progress.publicationRecorded &&
		!progress.cleanupRecorded &&
		active === attempt &&
		progress.resources.length > 0 &&
		progress.resources.every((r) => r.state === "probed");
	const blocked =
		!progress.publicationRecorded &&
		!progress.cleanupRecorded &&
		active === expectedPublication &&
		progress.resources.some((r) => r.state === "pending") &&
		!progress.resources.some((r) => r.state === "removed");
	return published && condition === "healthy"
		? "healthy"
		: blocked && condition === "health-failed"
			? "health-failed"
			: "unknown";
}

function refuse(): never {
	throw new AccessDenied();
}

export function stationRetryHost<
	A extends Authority,
	R extends Review,
	C extends Controller<R>,
>(
	context: AccessContext,
	input: {
		readonly release: Release<A, R, C>;
		readonly controller: C;
		readonly authority: A;
		readonly source: string;
		readonly generation: string;
		readonly previous: string | null;
		readonly port: number;
		readonly station: {
			route(
				port: number,
			): { attempt: string; service: string; target: number } | null;
		};
		readonly probe: ResourceCommandHost["observe"];
	},
): ResourceCommandHost {
	const { controller, release, source, authority, station, probe, port } =
		input;
	const generation = parseIdentifier(input.generation);
	const previous =
		input.previous === null ? null : parseIdentifier(input.previous);
	const { tenant, project, environment, resource } = context.scope;
	const deploymentId = [tenant, project, environment].join(":");
	const attempt = `release:${deploymentId}:${generation}`;
	const expectedPublication =
		previous === null ? null : `release:${deploymentId}:${previous}`;
	if (
		resource !== deploymentId ||
		context.tenant !== tenant ||
		context.actor.delegatedBy ||
		controller.actor.delegatedBy ||
		controller.actor.id !== context.actor.id ||
		controller.actor.kind !== context.actor.kind ||
		controller.store !== context.store ||
		previous === generation ||
		!Number.isInteger(port) ||
		port < 1 ||
		port > 65535
	)
		refuse();

	const review = () => {
		const { scope, registry } = authority;
		const current = release.planCompose(source, authority);
		if (
			scope.tenant !== tenant ||
			scope.project !== project ||
			scope.environment !== environment ||
			current.deploymentId !== deploymentId ||
			!current.decisions.length ||
			(current.hostingCommitment?.reservedMicros ?? 0) !== 0
		)
			refuse();
		const catalog = registry.definitions();
		for (const decision of current.decisions) {
			const matches = catalog.filter(
				(d) => d.port === decision.port && d.providerId === decision.providerId,
			);
			const selected = matches[0];
			if (
				!selected ||
				matches.length !== 1 ||
				selected.id !== decision.ranking[0]?.definitionId ||
				decision.catalogContentHash !== registry.catalogHash ||
				selected.providerId !== "self" ||
				selected.cost.pricingStatus !== "verified-zero" ||
				!/^0(?:\.0+)?$/.test(selected.cost.marginalPrice)
			)
				refuse();
		}
		return current;
	};
	const observe = async () => {
		const reviewed = review();
		const catalogHash = authority.registry.catalogHash;
		const progress = await release.readReleaseProgress(
			controller,
			source,
			authority,
			generation,
		);
		const fact = parseDeploymentObservation(await probe());
		const route = station.route(port);
		if (
			catalogHash !== authority.registry.catalogHash ||
			progress.attempt !== attempt ||
			fact.revision !== generation ||
			fact.rollbackRef !== (previous ?? "unpublished")
		)
			refuse();
		const condition = stationCondition(
			progress,
			attempt,
			route?.attempt ?? null,
			expectedPublication,
			fact.condition,
		);
		const evidenceRef = digest([
			"station-retry/v1",
			reviewed.planHash,
			authority.registry.catalogHash,
			reviewed.decisions.map((d) => [
				d.resource,
				d.ranking[0]?.definitionId ?? null,
				d.winner,
				d.catalogContentHash,
			]),
			attempt,
			expectedPublication,
			port,
			route ? [route.attempt, route.service, route.target] : null,
			progress.sequence,
			progress.resources.map((r) => [r.id, r.state]),
			fact.evidenceRef,
		]);
		return parseDeploymentObservation({ ...fact, evidenceRef, condition });
	};
	const matches = async (plan: DeploymentOperation) => {
		const fact = await observe();
		if (
			plan.request.action !== "retry" ||
			plan.request.target !== generation ||
			fact.condition !== "health-failed" ||
			fact.evidenceRef !== plan.before.evidenceRef ||
			fact.observedAtMs !== plan.before.observedAtMs
		)
			refuse();
	};
	return {
		...context,
		observe,
		effects: {
			retry: {
				maximumCostMicros: async (plan) => {
					await matches(plan);
					return 0;
				},
				execute: async (plan) => {
					await requireStarted(context, plan);
					const { planHash } = review();
					const catalogHash = authority.registry.catalogHash;
					let first = true;
					const authorize: Permit<R> = async (next, action, id, expected) => {
						if (
							action !== "apply" ||
							id !== attempt ||
							expected !== expectedPublication ||
							next.deploymentId !== deploymentId ||
							next.planHash !== planHash ||
							(await controller.authorize(next, action, id, expected)) !== true
						)
							return false;
						if (first) {
							await matches(plan);
							first = false;
						}
						if (
							review().planHash !== planHash ||
							catalogHash !== authority.registry.catalogHash
						)
							return false;
						await requireStarted(context, plan);
						return true;
					};
					const outcome = await release.reconcileRelease(
						{ ...controller, authorize },
						source,
						authority,
						{ planHash, generation, expectedPublication },
						"apply",
					);
					if (outcome !== "published" || first) refuse();
				},
				verify: async (_, after) => {
					const current = await observe();
					return (
						current.condition === "healthy" &&
						current.evidenceRef === after.evidenceRef &&
						current.observedAtMs === after.observedAtMs
					);
				},
			},
		},
	};
}
