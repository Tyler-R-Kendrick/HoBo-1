import {
	isCloudPlanObjective,
	type MatchDecided,
	type PlanRemediation,
	type ResourceIntent,
} from "../plan-types.js";
import type {
	PlannerRegistry,
	ResourceDefinition,
} from "../registry/catalog.js";
import type { HostingPlanningPass } from "./hosting-budget.js";
import {
	emptyPlacementContext,
	type PlacementContext,
	pickPlacementRegion,
	placementRejection,
	spreadSurvivors,
} from "./placement.js";
import {
	assessCostObjective,
	classifyPriceQuality,
	compareCatalogPrices,
} from "./price-quality.js";

export interface MatchAccepted {
	ok: true;
	decision: MatchDecided;
	region: string;
	definition: ResourceDefinition;
}

export interface MatchRejected {
	ok: false;
	remediation: PlanRemediation;
}

export type MatchOutcome = MatchAccepted | MatchRejected;

function rankByCost(a: ResourceDefinition, b: ResourceDefinition): number {
	if (a.specificity !== b.specificity) return b.specificity - a.specificity;
	if (a.priority !== b.priority) return b.priority - a.priority;
	return compareCatalogPrices(a.cost, b.cost) || a.id.localeCompare(b.id);
}

function pickRegion(intent: ResourceIntent, def: ResourceDefinition): string {
	if (intent.region) return intent.region;
	const regions = [...def.regions].sort();
	return regions[0] ?? "";
}

export function placementObjectiveProblem(
	objective: string,
	hosting: boolean,
	intent?: ResourceIntent,
): PlanRemediation | undefined {
	if (
		isCloudPlanObjective(objective) &&
		(objective !== "maximize-credits" || hosting)
	)
		return undefined;
	return {
		resource: intent?.name ?? "*",
		code: "placement.unsupported-objective",
		requiredPort: intent?.port ?? "",
		requiredFeatures: intent?.require ?? [],
		missing: [],
		remediation: `objective ${objective} requires an implemented ranking contract; maximize-credits requires fresh scoped hosting budget evidence`,
	};
}

export function matchResource(
	intent: ResourceIntent,
	registry: PlannerRegistry,
	placementContext?: PlacementContext,
	hosting?: HostingPlanningPass,
	unavailable?: ReadonlySet<string>,
): MatchOutcome {
	const problem = placementObjectiveProblem(
		intent.objective,
		hosting !== undefined,
		intent,
	);
	if (problem) return { ok: false, remediation: problem };
	const context = placementContext ?? emptyPlacementContext();
	const defs = registry.definitions();
	const candidates = defs.filter((def) => def.port === intent.port);

	const accepted: ResourceDefinition[] = [];
	const rejectedCandidates: { definitionId: string; reason: string }[] = [];
	let lastMissing: string[] | undefined;
	const unavailableHits: string[] = [];

	for (const candidate of candidates) {
		if (unavailable?.has(candidate.providerId)) {
			unavailableHits.push(candidate.providerId);
			rejectedCandidates.push({
				definitionId: candidate.id,
				reason: "provider-unavailable",
			});
			continue;
		}
		const verdict = candidate.satisfies({
			port: intent.port,
			features: intent.require,
		});
		if (verdict.kind === "full") {
			accepted.push(candidate);
		} else if (verdict.kind === "partial") {
			lastMissing = verdict.missing;
			if (intent.negotiation === "prefer") {
				accepted.push(candidate);
			} else {
				rejectedCandidates.push({
					definitionId: candidate.id,
					reason: `required features not satisfied: ${verdict.missing.join(", ")}`,
				});
			}
		} else {
			rejectedCandidates.push({
				definitionId: candidate.id,
				reason: "capability verdict none",
			});
		}
	}

	if (accepted.length === 0 && unavailableHits.length > 0) {
		const down = [...new Set(unavailableHits)].sort();
		return {
			ok: false,
			remediation: {
				resource: intent.name,
				code: "placement.providers-unavailable",
				requiredPort: intent.port,
				requiredFeatures: intent.require,
				missing: [],
				remediation: `every registered provider that satisfies port ${intent.port} for resource ${intent.name} is unavailable (${down.join(", ")}); register and approve another provider that supports this port and its required features`,
			},
		};
	}
	if (accepted.length === 0) {
		const heldMatch = registry
			.held?.()
			.find((held) => held.ports.includes(intent.port));
		if (heldMatch) {
			return {
				ok: false,
				remediation: {
					resource: intent.name,
					code: "capability.provider-not-approved",
					requiredPort: intent.port,
					requiredFeatures: intent.require,
					missing: [],
					suggestedProvider: heldMatch.providerId,
					remediation: `provider ${heldMatch.providerId} is installed but not approved; approve it (hobo add ${heldMatch.providerId}) so Matching can consider port ${intent.port}`,
				},
			};
		}
		const hasPort = candidates.length > 0;
		const remediation: PlanRemediation = {
			resource: intent.name,
			code: hasPort
				? "capability.required-not-satisfied"
				: "capability.port-unavailable",
			requiredPort: intent.port,
			requiredFeatures: intent.require,
			missing: lastMissing ?? [],
			remediation: hasPort
				? `register a provider that satisfies the required features on port ${intent.port}${lastMissing === undefined ? "" : ", or lower requirement to prefer"}`
				: `no registered provider advertises port ${intent.port} for resource ${intent.name}; register a provider that satisfies it or change the resource capability`,
		};
		return { ok: false, remediation };
	}

	const criteria = intent.placement;
	let survivors = accepted;
	if (criteria !== undefined) {
		survivors = [];
		for (const candidate of accepted) {
			const reason = placementRejection(candidate, criteria, context);
			if (reason === undefined) survivors.push(candidate);
			else rejectedCandidates.push({ definitionId: candidate.id, reason });
		}
		const spreadKept = spreadSurvivors(survivors, intent, context);
		if (spreadKept.length !== survivors.length) {
			const keptIds = new Set(spreadKept.map((c) => c.id));
			for (const candidate of survivors) {
				if (!keptIds.has(candidate.id)) {
					rejectedCandidates.push({
						definitionId: candidate.id,
						reason: "placement: spread across yards prefers a less-loaded yard",
					});
				}
			}
		}
		survivors = spreadKept;
		if (survivors.length === 0) {
			return {
				ok: false,
				remediation: {
					resource: intent.name,
					code: "placement.unsatisfiable",
					requiredPort: intent.port,
					requiredFeatures: intent.require,
					missing: rejectedCandidates
						.filter((entry) => entry.reason.startsWith("placement:"))
						.map((entry) => `${entry.definitionId}: ${entry.reason}`),
					remediation: `no candidate for port ${intent.port} satisfies the placement criteria for resource ${intent.name}; relax the selectors/affinity or register a provider in the required region/yard`,
				},
			};
		}
	}

	const normalizedCosts = new Map<string, number>();
	if (hosting) {
		survivors = survivors.filter((candidate) => {
			const quote = hosting.evaluate(intent.name, candidate);
			if (!quote.ok) {
				rejectedCandidates.push({
					definitionId: candidate.id,
					reason: quote.reason,
				});
				return false;
			}
			normalizedCosts.set(candidate.id, quote.allocation.expectedMicros);
			return true;
		});
		if (survivors.length === 0)
			return {
				ok: false,
				remediation: {
					resource: intent.name,
					code: "budget.no-eligible-offer",
					requiredPort: intent.port,
					requiredFeatures: intent.require,
					missing: rejectedCandidates.map(
						(candidate) => `${candidate.definitionId}: ${candidate.reason}`,
					),
					remediation:
						"no fresh, compatible quote fits the remaining bounded budget allowance; update evidence or explicitly fund a different plan",
				},
			};
	} else if (
		new Set(
			survivors
				.filter(
					(candidate) => classifyPriceQuality(candidate.cost) === "priced",
				)
				.map((candidate) => candidate.cost.unit),
		).size > 1
	) {
		return {
			ok: false,
			remediation: {
				resource: intent.name,
				code: "cost.incomparable-units",
				requiredPort: intent.port,
				requiredFeatures: intent.require,
				missing: [],
				remediation:
					"price units differ; supply hosting budget evidence with a common usage horizon before comparing them",
			},
		};
	}
	const ranked = [...survivors].sort((a, b) => {
		if (!hosting) return rankByCost(a, b);
		if (a.specificity !== b.specificity) return b.specificity - a.specificity;
		if (a.priority !== b.priority) return b.priority - a.priority;
		return (
			(normalizedCosts.get(a.id) ?? Infinity) -
				(normalizedCosts.get(b.id) ?? Infinity) || a.id.localeCompare(b.id)
		);
	});
	if (criteria?.pickN !== undefined && ranked.length < criteria.pickN.count) {
		return {
			ok: false,
			remediation: {
				resource: intent.name,
				code: "placement.cardinality-unsatisfiable",
				requiredPort: intent.port,
				requiredFeatures: intent.require,
				missing: [],
				remediation: `placement pickN=${criteria.pickN.count} requires at least ${criteria.pickN.count} distinct satisfying candidates for resource ${intent.name}; only ${ranked.length} matched — register more providers advertising port ${intent.port} or lower the cardinality`,
			},
		};
	}
	const winner = ranked[0] as ResourceDefinition;
	const region =
		criteria !== undefined
			? pickPlacementRegion(intent, winner, context)
			: pickRegion(intent, winner);
	const losers = ranked
		.slice(1)
		.map((d) => ({ definitionId: d.id, reason: "outranked" }));
	const runnerUp = ranked[1];
	const tie =
		runnerUp !== undefined &&
		winner.specificity === runnerUp.specificity &&
		winner.priority === runnerUp.priority &&
		(hosting
			? normalizedCosts.get(winner.id) === normalizedCosts.get(runnerUp.id)
			: compareCatalogPrices(winner.cost, runnerUp.cost) === 0);
	const allRejected = [...rejectedCandidates, ...losers];
	const priceQuality = assessCostObjective({
		objective: intent.objective,
		candidates: survivors,
	});

	const decision: MatchDecided = {
		deploymentId: "",
		resource: intent.name,
		winner: `${winner.providerId}.${winner.port}`,
		providerId: winner.providerId,
		port: winner.port,
		specificity: winner.specificity,
		rejectedCandidates: allRejected,
		ranking: ranked.map((d) => ({
			definitionId: d.id,
			providerId: d.providerId,
			specificity: d.specificity,
			priority: d.priority,
		})),
		tie,
		objective: intent.objective,
		rationale: hosting
			? "expected incremental cost after shared entitlements; bounded exposure within budget; stable tiebreak=definition-id"
			: !priceQuality.claimable
				? `cost optimum unclaimed: ${priceQuality.reason}; stable tiebreak=definition-id`
				: "min-cost within constraints; stable tiebreak=definition-id",
		catalogContentHash: registry.catalogHash,
	};
	if (region) decision.region = region;

	return { ok: true, decision, region, definition: winner };
}
