import type {
	PostgresMonthlyFeeQuote,
	PostgresOffer,
} from "@hobo/cloud-defaults";
import {
	catalogHashOf,
	intervalCovers,
	PricingFault,
	parseDecimal,
	parseUtc,
	resolveProduct,
	tryResolveRateCard,
} from "@hobo-labs/engine/pricing";

type Catalog = Parameters<typeof tryResolveRateCard>[0];
type Agreement = Parameters<typeof tryResolveRateCard>[1];

export interface PostgresCommercialPricing {
	readonly catalog: Catalog;
	readonly at: string;
	readonly horizon: string;
	binding(offer: PostgresOffer): PostgresCommercialBinding | undefined;
}

export interface PostgresCommercialBinding {
	readonly agreement: Agreement;
	readonly providerId: string;
	readonly monthlyFeeChargeId: string;
}

function quotePostgresMonthlyFee(
	pricing: PostgresCommercialPricing,
	offer: PostgresOffer,
): PostgresMonthlyFeeQuote | undefined {
	const binding = pricing.binding(offer);
	if (!binding) return undefined;
	const { agreement, monthlyFeeChargeId } = binding;
	const evidence = agreement.evidence;
	if (
		agreement.status !== "active" ||
		agreement.billingPeriod?.interval !== "monthly" ||
		agreement.term === undefined ||
		evidence === undefined ||
		!evidence.source.trim() ||
		!evidence.evidenceHash.trim()
	)
		return undefined;

	const { catalog, at, horizon } = pricing;
	try {
		const start = parseUtc(at, "at");
		const end = parseUtc(horizon, "horizon");
		if (
			start >= end ||
			parseUtc(evidence.observedAt, "observedAt") > start ||
			parseUtc(evidence.validFrom, "validFrom") > start ||
			parseUtc(evidence.validUntil, "validUntil") < end ||
			!intervalCovers(agreement.term, at, horizon) ||
			resolveProduct(catalog, agreement.productId).providerId !==
				binding.providerId
		)
			return undefined;
	} catch (error) {
		if (error instanceof PricingFault) return undefined;
		throw error;
	}
	const result = tryResolveRateCard(catalog, agreement, at, horizon);
	if (!result.ok || result.card.currency !== "USD") return undefined;
	const card = result.card;
	const charge = card.charges.find(
		(entry) => entry.base?.id === monthlyFeeChargeId,
	);
	if (
		charge?.base === undefined ||
		charge.base.exclusiveGroup !== undefined ||
		Object.keys(charge.base.selectors).length > 0 ||
		charge.variant.case !== "fixed"
	)
		return undefined;
	const fee = charge.variant.value;
	if (
		fee.cadence !== "monthly" ||
		fee.quantityDimension !== undefined ||
		fee.amount === undefined
	)
		return undefined;
	const decimal = parseDecimal(fee.amount.decimal);
	if (decimal === undefined || decimal.scale > 6) return undefined;
	const micros = Number(decimal.coefficient * 10n ** BigInt(6 - decimal.scale));
	if (!Number.isSafeInteger(micros)) return undefined;
	return {
		monthlyFeeMicros: micros,
		monthlyFeeEvidence: {
			agreementId: agreement.id,
			productId: agreement.productId,
			rateCardId: card.id,
			rateCardVersion: card.version,
			catalogHash: catalogHashOf(catalog),
			chargeId: monthlyFeeChargeId,
			source: evidence.source,
			evidenceHash: evidence.evidenceHash,
		},
	};
}

export function postgresCommercialFeeSource(
	pricing: PostgresCommercialPricing,
) {
	return (offer: PostgresOffer) => quotePostgresMonthlyFee(pricing, offer);
}
