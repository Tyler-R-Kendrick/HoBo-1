import {
	type BudgetRoutingDisclosure,
	compareDecimal,
	isQuoteVector,
	type Money,
	type PricingAvailability,
	QuoteEngine,
	type QuoteScenario,
	type QuoteVector,
	quoteAvailablePricing,
} from "@hobo/economics-pricing";
import { compareCodeUnits } from "./order.js";
import { type RankingEvidence, rankingEvidence } from "./quote-evidence.js";

export const QUOTED_DISPATCH_SCHEMA_VERSION = "hobo.dispatcher/quote";
export const QUOTED_DISPATCH_OBJECTIVE = "min-incremental-billed" as const;

export type QuotedDispatchCategory =
	| "runner"
	| "build-machine"
	| "traffic-backend";
export type DispatchCostQuote = Omit<QuoteVector, "allocatedEffective">;
export type DispatchBudgetDisclosure = Readonly<
	Omit<BudgetRoutingDisclosure, "$typeName" | "evaluation" | "reservation"> & {
		evaluation: "not-evaluated";
		reservation: "not-created";
	}
>;

const BUDGET_DISCLOSURE: DispatchBudgetDisclosure = Object.freeze({
	evaluation: "not-evaluated",
	reservation: "not-created",
});

export type QuotedDispatchCandidate = { providerId: string } & (
	| { scenario: QuoteScenario; pricing?: never }
	| { pricing: PricingAvailability; scenario?: never }
);

export interface QuotedDispatchRequest {
	dispatchId: string;
	category: QuotedDispatchCategory;
	objective?: typeof QUOTED_DISPATCH_OBJECTIVE;
	candidates: readonly QuotedDispatchCandidate[];
}

export interface QuotedDispatchRejection {
	providerId: string;
	code: string;
	reason: string;
}

export interface QuotedDispatchRanking {
	providerId: string;
	rank: number;
	incrementalBilled: Money;
	quote: DispatchCostQuote;
	pricingModel?: {
		source: "developer-supplied";
		modelId: string;
		revision: string;
	};
}

export type QuotedDispatchDecision =
	| {
			ok: true;
			schema: typeof QUOTED_DISPATCH_SCHEMA_VERSION;
			objective: typeof QUOTED_DISPATCH_OBJECTIVE;
			budget: DispatchBudgetDisclosure;
			selectedProvider: string;
			ranking: QuotedDispatchRanking[];
			rejectedCandidates: QuotedDispatchRejection[];
			dispatchEvent: {
				type: "dispatch.Decided";
				data: {
					dispatchId: string;
					category: QuotedDispatchCategory;
					schema: typeof QUOTED_DISPATCH_SCHEMA_VERSION;
					objective: typeof QUOTED_DISPATCH_OBJECTIVE;
					budget: DispatchBudgetDisclosure;
					selectedProvider: string;
					ranking: QuotedDispatchRanking[];
					rejectedCandidates: QuotedDispatchRejection[];
				};
			};
	  }
	| {
			ok: false;
			schema: typeof QUOTED_DISPATCH_SCHEMA_VERSION;
			objective: typeof QUOTED_DISPATCH_OBJECTIVE;
			budget: DispatchBudgetDisclosure;
			reason: string;
			ranking: [];
			rejectedCandidates: QuotedDispatchRejection[];
	  };

function withoutAllocatedEffective(quote: QuoteVector): DispatchCostQuote {
	const { allocatedEffective: _advisory, ...dispatchQuote } = quote;
	return dispatchQuote;
}

function reject(
	candidate: QuotedDispatchCandidate,
	code: string,
	reason: string,
): QuotedDispatchRejection {
	return { providerId: candidate.providerId, code, reason };
}

export function decideQuotedDispatch(
	request: QuotedDispatchRequest,
	quoteEngine: Pick<typeof QuoteEngine, "quote"> = QuoteEngine,
): QuotedDispatchDecision {
	if (
		request.objective !== undefined &&
		request.objective !== QUOTED_DISPATCH_OBJECTIVE
	) {
		throw new TypeError("objective must be min-incremental-billed");
	}
	if (request.dispatchId.length === 0) {
		throw new TypeError("dispatchId must be a non-empty string");
	}
	const objective = QUOTED_DISPATCH_OBJECTIVE;
	const candidates = [...request.candidates];
	if (
		new Set(candidates.map((candidate) => candidate.providerId)).size !==
		candidates.length
	) {
		throw new TypeError("candidate providerId values must be unique");
	}
	if (candidates.some((candidate) => candidate.providerId.length === 0)) {
		throw new TypeError("candidate providerId must be a non-empty string");
	}
	candidates.sort((left, right) =>
		compareCodeUnits(left.providerId, right.providerId),
	);

	const rejectedCandidates: QuotedDispatchRejection[] = [];
	const priced: ({
		candidate: QuotedDispatchCandidate;
		quote: QuoteVector;
		scenario: QuoteScenario;
		pricingModel?: QuotedDispatchRanking["pricingModel"];
	} & RankingEvidence)[] = [];
	for (const candidate of candidates) {
		if (candidate.pricing !== undefined && candidate.scenario !== undefined) {
			rejectedCandidates.push(
				reject(
					candidate,
					"PRICING_MODEL_INVALID",
					"declare one pricing source",
				),
			);
			continue;
		}
		let result: ReturnType<typeof QuoteEngine.quote>;
		let pricingModel: QuotedDispatchRanking["pricingModel"];
		let scenario: QuoteScenario;
		if (candidate.pricing !== undefined) {
			const available = quoteAvailablePricing(
				candidate.providerId,
				candidate.pricing,
			);
			if (available.ok === false) {
				rejectedCandidates.push(
					reject(candidate, available.code, available.reason),
				);
				continue;
			}
			result = available.quote;
			scenario = available.scenario;
			pricingModel = {
				source: available.source,
				modelId: available.modelId,
				revision: available.revision,
			};
		} else if (candidate.scenario !== undefined) {
			if (
				candidate.scenario.state?.completeness !== "complete" ||
				candidate.scenario.options?.allowPartialFinancialState
			) {
				rejectedCandidates.push(
					reject(
						candidate,
						"INCOMPLETE_FINANCIAL_STATE",
						"a complete financial state is required for routing",
					),
				);
				continue;
			}
			scenario = candidate.scenario;
			result = quoteEngine.quote(scenario);
		} else {
			rejectedCandidates.push(
				reject(
					candidate,
					"PRICING_MODEL_UNAVAILABLE",
					"pricing availability was not declared",
				),
			);
			continue;
		}
		if (!isQuoteVector(result)) {
			rejectedCandidates.push(reject(candidate, result.code, result.message));
			continue;
		}
		const evidence = rankingEvidence(result, scenario);
		if (!evidence) {
			rejectedCandidates.push(
				reject(
					candidate,
					"INCOMPLETE_FINANCIAL_STATE",
					"quote has incomplete or incomparable financial evidence",
				),
			);
			continue;
		}
		const entry: (typeof priced)[number] = {
			candidate,
			quote: result,
			scenario,
			pricingModel,
			...evidence,
		};
		priced.push(entry);
	}

	const currencies = new Set(
		priced.map((entry) => entry.incrementalBilled.currency),
	);
	const windows = new Set(
		priced.map(({ scenario, tenantId }) =>
			JSON.stringify([
				scenario.action,
				Date.parse(scenario.at),
				Date.parse(scenario.horizon),
				tenantId,
			]),
		),
	);
	const comparisonFailure =
		currencies.size > 1
			? {
					code: "CROSS_CURRENCY",
					reason: "candidate quote currencies cannot be compared",
				}
			: windows.size > 1
				? {
						code: "INCOMPARABLE_SCENARIOS",
						reason:
							"candidate quotes must share a tenant, action and time window",
					}
				: undefined;
	if (comparisonFailure)
		for (const entry of priced)
			rejectedCandidates.push(
				reject(
					entry.candidate,
					comparisonFailure.code,
					comparisonFailure.reason,
				),
			);
	const comparable = comparisonFailure ? [] : priced;
	comparable.sort((left, right) => {
		const billed = compareDecimal(left.billedDecimal, right.billedDecimal);
		if (billed !== 0) return billed;
		const waste = compareDecimal(left.wasteTotal, right.wasteTotal);
		if (waste !== 0) return waste;
		return left.earliestExpiry - right.earliestExpiry || 0;
	});
	const ranking = comparable.map((entry, index) => {
		const ranked: QuotedDispatchRanking = {
			providerId: entry.candidate.providerId,
			rank: index + 1,
			incrementalBilled: entry.incrementalBilled,
			quote: withoutAllocatedEffective(entry.quote),
		};
		if (entry.pricingModel !== undefined)
			ranked.pricingModel = entry.pricingModel;
		return ranked;
	});
	rejectedCandidates.sort((left, right) =>
		compareCodeUnits(left.providerId, right.providerId),
	);
	const winner = ranking[0];
	if (winner === undefined) {
		return {
			ok: false,
			schema: QUOTED_DISPATCH_SCHEMA_VERSION,
			objective,
			budget: BUDGET_DISCLOSURE,
			reason:
				comparisonFailure?.reason ??
				(candidates.length === 0
					? "no dispatch candidates"
					: "no completely priced dispatch candidates"),
			ranking: [],
			rejectedCandidates,
		};
	}
	return {
		ok: true,
		schema: QUOTED_DISPATCH_SCHEMA_VERSION,
		objective,
		budget: BUDGET_DISCLOSURE,
		selectedProvider: winner.providerId,
		ranking,
		rejectedCandidates,
		dispatchEvent: {
			type: "dispatch.Decided",
			data: {
				dispatchId: request.dispatchId,
				category: request.category,
				schema: QUOTED_DISPATCH_SCHEMA_VERSION,
				objective,
				budget: BUDGET_DISCLOSURE,
				selectedProvider: winner.providerId,
				ranking,
				rejectedCandidates,
			},
		},
	};
}
