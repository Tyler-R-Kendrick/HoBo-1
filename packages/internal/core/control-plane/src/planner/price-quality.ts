import { isUnavailablePricingUnit, MAX_PRICING_UNIT_LENGTH } from "@hobo/core";
import {
	compareDecimal,
	type Decimal,
	parseDecimal,
} from "@hobo/economics-pricing";
import type { ResourceDefinition } from "../registry/catalog.js";

export type PriceQuality = "priced" | "unpriced" | "unparseable";

export interface DeclaredCost {
	readonly sku: string;
	readonly unit: string;
	readonly marginalPrice: string;
	readonly pricingStatus?: "unknown" | "estimate" | "verified-zero";
}

export interface PricedCandidate {
	readonly id: string;
	readonly cost: DeclaredCost;
}

export type CostClaimReason =
	| "unsupported-objective"
	| "no-candidates"
	| "unpriced-candidates"
	| "unparseable-prices";

export interface CostObjectiveInput {
	readonly objective: string;
	readonly candidates: readonly PricedCandidate[];
}

export interface CostObjectiveVerdict {
	readonly claimable: boolean;
	readonly reason?: CostClaimReason;
	readonly unpriced: readonly string[];
	readonly unparseable: readonly string[];
	readonly coverage: number;
}

const NON_COST_OBJECTIVES: ReadonlySet<string> = new Set([
	"latency",
	"carbon",
	"single-provider",
	"maximize-credits",
]);
const CATALOG_DECIMAL = /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/u;
const MAX_CATALOG_DECIMAL_LENGTH = 128;

export function compareCatalogDecimals(
	left: string,
	right: string,
): number | undefined {
	if (
		left.length > MAX_CATALOG_DECIMAL_LENGTH ||
		right.length > MAX_CATALOG_DECIMAL_LENGTH ||
		!CATALOG_DECIMAL.test(left) ||
		!CATALOG_DECIMAL.test(right)
	)
		return undefined;
	const [leftInteger = "", leftFraction = ""] = left.split(".");
	const [rightInteger = "", rightFraction = ""] = right.split(".");
	if (leftInteger.length !== rightInteger.length)
		return leftInteger.length < rightInteger.length ? -1 : 1;
	if (leftInteger !== rightInteger) return leftInteger < rightInteger ? -1 : 1;
	const length = Math.max(leftFraction.length, rightFraction.length);
	const leftPadded = leftFraction.padEnd(length, "0");
	const rightPadded = rightFraction.padEnd(length, "0");
	return leftPadded === rightPadded ? 0 : leftPadded < rightPadded ? -1 : 1;
}

type CatalogPrice =
	| { quality: "priced"; amount: Decimal }
	| { quality: "unpriced" | "unparseable" };

function catalogPrice(cost: DeclaredCost): CatalogPrice {
	if (cost.unit.length > MAX_PRICING_UNIT_LENGTH)
		return { quality: "unparseable" };
	if (cost.pricingStatus === "unknown") return { quality: "unpriced" };
	if (
		cost.pricingStatus !== undefined &&
		cost.pricingStatus !== "estimate" &&
		cost.pricingStatus !== "verified-zero"
	)
		return { quality: "unparseable" };
	if (
		cost.sku.trim().length === 0 ||
		isUnavailablePricingUnit(cost.unit) ||
		cost.marginalPrice.length === 0
	)
		return { quality: "unpriced" };
	const amount =
		cost.marginalPrice.length > MAX_CATALOG_DECIMAL_LENGTH ||
		!CATALOG_DECIMAL.test(cost.marginalPrice)
			? undefined
			: parseDecimal(cost.marginalPrice);
	if (amount === undefined) return { quality: "unparseable" };
	if (amount.coefficient === 0n) {
		return cost.pricingStatus === "verified-zero"
			? { quality: "priced", amount }
			: { quality: "unpriced" };
	}
	return cost.pricingStatus === "verified-zero"
		? { quality: "unparseable" }
		: { quality: "priced", amount };
}

export function classifyPriceQuality(cost: DeclaredCost): PriceQuality {
	return catalogPrice(cost).quality;
}

export function compareCatalogPrices(
	left: DeclaredCost,
	right: DeclaredCost,
): number {
	const a = catalogPrice(left);
	const b = catalogPrice(right);
	if (a.quality === "priced" && b.quality === "priced")
		return compareDecimal(a.amount, b.amount);
	return Number(b.quality === "priced") - Number(a.quality === "priced");
}

export function definitionPriceQuality(
	definition: ResourceDefinition,
): PriceQuality {
	return classifyPriceQuality(definition.cost);
}

export function assessCostObjective(
	input: CostObjectiveInput,
): CostObjectiveVerdict {
	const unpriced: string[] = [];
	const unparseable: string[] = [];
	let priced = 0;

	for (const candidate of input.candidates) {
		const quality = classifyPriceQuality(candidate.cost);
		if (quality === "priced") priced += 1;
		else if (quality === "unpriced") unpriced.push(candidate.id);
		else unparseable.push(candidate.id);
	}

	unpriced.sort();
	unparseable.sort();

	const coverage =
		input.candidates.length === 0 ? 0 : priced / input.candidates.length;

	if (NON_COST_OBJECTIVES.has(input.objective))
		return { claimable: true, unpriced, unparseable, coverage };

	const reason: CostClaimReason | undefined =
		input.objective !== "min-cost"
			? "unsupported-objective"
			: input.candidates.length === 0
				? "no-candidates"
				: unparseable.length > 0
					? "unparseable-prices"
					: unpriced.length > 0
						? "unpriced-candidates"
						: undefined;

	return {
		claimable: reason === undefined,
		...(reason === undefined ? undefined : { reason }),
		unpriced,
		unparseable,
		coverage,
	};
}
