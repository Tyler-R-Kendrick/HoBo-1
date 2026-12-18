import type {
	ProviderAgreement,
	QuoteScenario,
} from "./_generated/pricing_pb.js";
import { hasBaselineCharges } from "./agreement-status.js";
import { billingBucket } from "./commitment-bucket.js";
import { PricingFault } from "./state.js";
import { utcMillis } from "./time-order.js";

function unsupported(): PricingFault {
	return new PricingFault(
		"PRICING_MODEL_UNSUPPORTED",
		"the quote must fit one unambiguous provider billing period",
	);
}

function validatePeriod(
	agreement: ProviderAgreement,
	at: number,
	horizon: number,
): void {
	const bucket = billingBucket(at, agreement.billingPeriod);
	if (horizon > bucket.end) throw unsupported();
}

export function validateBillingPeriods(scenario: QuoteScenario): void {
	const state = scenario.state;
	if (state === undefined) throw unsupported();
	const at = utcMillis(scenario.at);
	const horizon = utcMillis(scenario.horizon);
	const used = new Set([
		...scenario.baseline.map((item) => item.agreementRef),
		...scenario.candidate.map((item) => item.agreementRef),
	]);
	for (const agreement of state.agreements)
		if (hasBaselineCharges(agreement.status) || used.has(agreement.id))
			validatePeriod(agreement, at, horizon);
}
