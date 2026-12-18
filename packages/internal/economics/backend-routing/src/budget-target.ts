export interface BudgetServiceOffer<Target extends object = object> {
	readonly target: Target;
	readonly endpointUrl: string;
	readonly remainingCreditsMicros: number;
	readonly estimatedMonthlyCostMicros: number;
	readonly healthy: boolean;
}

export interface BudgetRoutingDecision<
	Offer extends BudgetServiceOffer = BudgetServiceOffer,
> {
	readonly selected: Offer;
	readonly fallback: Offer | undefined;
	readonly netCostMicros: number;
	readonly reason:
		| "credits-preferred"
		| "lowest-cost-within-budget"
		| "incumbent-held-hysteresis";
}

export class BudgetRouterError extends Error {
	readonly _tag = "BudgetRouterError";
	readonly reason: "budget-exhausted" | "no-healthy-offers";

	constructor(input: { reason: BudgetRouterError["reason"]; message: string }) {
		super(input.message);
		this.name = this._tag;
		this.reason = input.reason;
	}
}

export function selectBudgetTarget<Offer extends BudgetServiceOffer>(input: {
	readonly offers: readonly Offer[];
	readonly budgetCeilingMicros: number;
	readonly incumbent?: Offer["target"];
	readonly minSavingsToSwitchMicros?: number;
}): BudgetRoutingDecision<Offer> {
	requireMicros(input.budgetCeilingMicros, "budgetCeilingMicros");
	const minSavings = input.minSavingsToSwitchMicros ?? 0;
	requireMicros(minSavings, "minSavingsToSwitchMicros");
	const prices = new Map(
		input.offers.map((offer) => [offer, netOfferMicros(offer)]),
	);
	const healthy = input.offers.filter((offer) => offer.healthy);
	const scored = healthy
		.map((offer) => {
			const netCostMicros = prices.get(offer);
			if (netCostMicros === undefined) throw new RangeError("unpriced offer");
			return { offer, netCostMicros };
		})
		.filter((entry) => entry.netCostMicros <= input.budgetCeilingMicros)
		.sort((left, right) => {
			if (left.netCostMicros !== right.netCostMicros) {
				return left.netCostMicros - right.netCostMicros;
			}
			return (
				right.offer.remainingCreditsMicros - left.offer.remainingCreditsMicros
			);
		});

	const best = scored[0];
	if (best === undefined) {
		if (healthy.length === 0) {
			throw new BudgetRouterError({
				reason: "no-healthy-offers",
				message: "No hosting offer is healthy",
			});
		}
		throw new BudgetRouterError({
			reason: "budget-exhausted",
			message: "Every healthy hosting offer exceeds the budget ceiling",
		});
	}

	const incumbent =
		input.incumbent !== undefined
			? scored.find((entry) => entry.offer.target === input.incumbent)
			: undefined;
	if (
		incumbent !== undefined &&
		incumbent.offer.target !== best.offer.target &&
		incumbent.netCostMicros - best.netCostMicros < minSavings
	) {
		return {
			selected: incumbent.offer,
			fallback: best.offer,
			netCostMicros: incumbent.netCostMicros,
			reason: "incumbent-held-hysteresis",
		};
	}

	const fallback = scored[1];
	return {
		selected: best.offer,
		fallback: fallback?.offer,
		netCostMicros: best.netCostMicros,
		reason:
			best.offer.remainingCreditsMicros > 0
				? "credits-preferred"
				: "lowest-cost-within-budget",
	};
}

function requireMicros(value: number, field: string): void {
	if (!Number.isSafeInteger(value) || value < 0)
		throw new TypeError(
			`${field} must be a non-negative safe integer in micros`,
		);
}

export function netOfferMicros(offer: BudgetServiceOffer) {
	if (
		offer.target === null ||
		// oxlint-disable-next-line anti-slop/no-runtime-typeof
		typeof offer.target !== "object" ||
		Array.isArray(offer.target)
	)
		throw new TypeError("budget offer requires its target object");
	requireMicros(offer.estimatedMonthlyCostMicros, "estimatedMonthlyCostMicros");
	requireMicros(offer.remainingCreditsMicros, "remainingCreditsMicros");
	return Math.max(
		0,
		offer.estimatedMonthlyCostMicros - offer.remainingCreditsMicros,
	);
}
