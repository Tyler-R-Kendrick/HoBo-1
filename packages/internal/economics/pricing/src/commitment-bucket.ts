import type {
	BillingPeriod,
	Commitment,
	QuoteScenario,
	RateCard,
} from "./_generated/pricing_pb.js";
import { PricingFault, parseUtc, scopeMatches } from "./state.js";

type Bucket = { start: number; end: number };
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function calendarAnniversary(anchor: Date, months: number): number {
	const date = new Date(anchor);
	date.setUTCDate(1);
	date.setUTCMonth(date.getUTCMonth() + months);
	const last = new Date(date);
	last.setUTCMonth(last.getUTCMonth() + 1, 0);
	date.setUTCDate(Math.min(anchor.getUTCDate(), last.getUTCDate()));
	return date.getTime();
}

function fixedBucket(at: number, anchor: number, duration: number): Bucket {
	const start = anchor + Math.floor((at - anchor) / duration) * duration;
	return { start, end: start + duration };
}

export function billingBucket(
	at: number,
	period: BillingPeriod | undefined,
): Bucket {
	if (period === undefined || period.timeZone !== "UTC") {
		throw new PricingFault(
			"INCOMPLETE_FINANCIAL_STATE",
			"a UTC billing calendar is required for the commitment",
		);
	}
	const anchor = new Date(parseUtc(period.anchor, "billingPeriod.anchor"));
	if (period.interval === "daily")
		return fixedBucket(at, anchor.getTime(), DAY);
	if (period.interval === "weekly")
		return fixedBucket(at, anchor.getTime(), 7 * DAY);
	if (period.interval !== "monthly" && period.interval !== "yearly") {
		throw new PricingFault(
			"PRICING_MODEL_UNSUPPORTED",
			"commitment has an unsupported billing interval",
		);
	}
	const now = new Date(at);
	const stride = period.interval === "yearly" ? 12 : 1;
	const difference =
		(now.getUTCFullYear() - anchor.getUTCFullYear()) * 12 +
		now.getUTCMonth() -
		anchor.getUTCMonth();
	let months = Math.floor(difference / stride) * stride;
	if (calendarAnniversary(anchor, months) > at) months -= stride;
	return {
		start: calendarAnniversary(anchor, months),
		end: calendarAnniversary(anchor, months + stride),
	};
}

export type AgreementCalendar = {
	productId: string;
	card: RateCard;
	period: BillingPeriod | undefined;
};

export function commitmentBucket(
	commitment: Commitment,
	calendars: readonly AgreementCalendar[],
	scenario: QuoteScenario,
	asOf: string,
): Bucket | undefined {
	const at = parseUtc(scenario.at, "scenario.at");
	const horizon = parseUtc(scenario.horizon, "scenario.horizon");
	const observed = parseUtc(asOf, "state.asOf");
	let bucket: Bucket | undefined;
	for (const { productId, card, period } of calendars) {
		if (
			!card.charges.some(
				(charge) =>
					charge.base !== undefined &&
					scopeMatches(
						commitment.scope,
						productId,
						card.id,
						charge.base.id,
						charge.variant.case === "usage"
							? charge.variant.value.dimension
							: charge.variant.case === "fixed"
								? (charge.variant.value.quantityDimension ?? "agreement")
								: "",
					),
			)
		)
			continue;

		if (
			commitment.bucketGranularity !== "hour" &&
			commitment.bucketGranularity !== "billing-period"
		) {
			throw new PricingFault(
				"PRICING_MODEL_UNSUPPORTED",
				`commitment ${commitment.id} has unsupported bucket granularity`,
			);
		}
		const current =
			commitment.bucketGranularity === "hour"
				? fixedBucket(at, 0, HOUR)
				: billingBucket(at, period);
		if (commitment.term === undefined)
			throw new PricingFault(
				"INCOMPLETE_FINANCIAL_STATE",
				"commitment term required",
			);
		current.start = Math.max(
			current.start,
			parseUtc(commitment.term.start, "commitment.term.start"),
		);
		if (commitment.term.end !== undefined)
			current.end = Math.min(
				current.end,
				parseUtc(commitment.term.end, "commitment.term.end"),
			);
		if (observed < current.start)
			throw new PricingFault(
				"STALE_OBSERVATION",
				`commitment ${commitment.id} balance predates the current bucket`,
			);
		if (at >= current.end || horizon > current.end)
			throw new PricingFault(
				"PRICING_MODEL_UNSUPPORTED",
				`commitment ${commitment.id} ${commitment.bucketGranularity} bucket does not cover the action window`,
			);
		if (
			bucket &&
			(bucket.start !== current.start || bucket.end !== current.end)
		) {
			throw new PricingFault(
				"INCOMPLETE_FINANCIAL_STATE",
				`commitment ${commitment.id} covers conflicting billing calendars`,
			);
		}
		bucket = current;
	}
	return bucket;
}
