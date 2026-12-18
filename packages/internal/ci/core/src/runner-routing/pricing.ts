import { createHash } from "node:crypto";
import {
	catalogHashOf,
	parseDecimal,
	parseQuoteScenario,
	type QuoteScenario,
	stateHashOf,
} from "@hobo/economics-pricing";
import { ciUsageAtOrBefore, shiftCiUsageInstant } from "../usage-time.js";
import type { RunnerFinancialModel } from "./models.js";

const RUNNER_MINUTE = "runner-minute";
const PLAN = "plan";
const USD = "USD";

const MICROS_SCALE = 6;

export function usdToMicrosCeil(decimal: string): number | undefined {
	const parsed = parseDecimal(decimal);
	if (parsed === undefined || parsed.coefficient < 0n) return undefined;
	const shift = MICROS_SCALE - parsed.scale;
	let micros: bigint;
	if (shift >= 0) micros = parsed.coefficient * 10n ** BigInt(shift);
	else {
		const divisor = 10n ** BigInt(-shift);
		micros = parsed.coefficient / divisor + 1n;
	}
	return micros <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(micros) : undefined;
}

const MINUTE_METER = {
	dimension: RUNNER_MINUTE,
	unit: "minute",
	aggregation: "sum",
} as const;
const WHOLE_MINUTE_CEILING = {
	scope: "event",
	multiple: "1",
	mode: "ceil",
} as const;

export type RunnerCommercialState = Readonly<{
	subscribed: boolean;
	allowanceRemainingMinutes?: string;
}>;

export type RunnerQuoteRequest = Readonly<{
	model: RunnerFinancialModel;
	state: RunnerCommercialState;
	tenantId: string;
	minutes: number;
	at: string;
	horizon?: string;
}>;

function monthStart(at: string): string {
	const date = new Date(at);
	return new Date(
		Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1),
	).toISOString();
}

function nextMonthStart(at: string): string {
	const date = new Date(at);
	return new Date(
		Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1),
	).toISOString();
}

function compact(iso: string): string {
	return iso.replace(".000Z", "Z");
}

export function runnerEvidenceCovers(
	model: RunnerFinancialModel,
	at: string,
	minutes: number,
): boolean {
	return (
		ciUsageAtOrBefore(model.evidence.observedAt, at) &&
		ciUsageAtOrBefore(at, model.evidence.validUntil, minutes * 60_000)
	);
}

export function runnerQuoteHorizon(request: RunnerQuoteRequest): string {
	const at = Date.parse(request.at);
	const jobEnd = at + request.minutes * 60_000;
	if (!runnerEvidenceCovers(request.model, request.at, request.minutes))
		return compact(new Date(jobEnd).toISOString());
	const periodEnd = Date.parse(nextMonthStart(request.at));
	return compact(
		new Date(
			Math.min(periodEnd - 1, Date.parse(request.model.evidence.validUntil)),
		).toISOString(),
	);
}

export function runnerQuoteScenario(
	request: RunnerQuoteRequest,
): QuoteScenario {
	const { model, state } = request;
	const nativeAt = request.at;
	if (!Number.isFinite(Date.parse(nativeAt)))
		throw new TypeError("runner quote requires an authoritative current time");
	if (!Number.isSafeInteger(request.minutes) || request.minutes < 1)
		throw new TypeError("runner quote requires whole positive minutes");
	const covered = runnerEvidenceCovers(model, nativeAt, request.minutes);
	const billingInstant = (value: string) =>
		covered ? compact(new Date(Date.parse(value)).toISOString()) : value;
	const at = billingInstant(nativeAt);
	const observedAt = billingInstant(model.evidence.observedAt);
	const validUntil = billingInstant(model.evidence.validUntil);
	const evidenceHash = `sha256:${createHash("sha256")
		.update(
			JSON.stringify([
				model.evidence.source,
				shiftCiUsageInstant(model.evidence.observedAt, 0),
				shiftCiUsageInstant(model.evidence.validUntil, 0),
			]),
		)
		.digest("hex")}`;
	const periodStart = compact(monthStart(at));
	const periodEnd = compact(nextMonthStart(at));
	const interval = {
		start: observedAt,
		end: validUntil,
	};
	const evidence = {
		source: model.evidence.source,
		observedAt,
		validFrom: observedAt,
		validUntil,
		evidenceHash,
	};
	const rateCardId = `${model.id}-rates`;
	const scope = {
		productIds: [model.id],
		rateCardIds: [rateCardId],
		chargeIds: ["usage"],
		dimensions: [RUNNER_MINUTE],
	};
	const allowanceId = `${model.id}-included-minutes`;
	const allowance =
		model.monthlyFreeMinutes === undefined
			? undefined
			: {
					id: allowanceId,
					tenantId: request.tenantId,
					included: { decimal: model.monthlyFreeMinutes, unit: "minute" },
					scope,
					recurrence: { interval: "monthly" },
					effective: { start: periodStart, end: periodEnd },
					rollover: { max: "0", reset: true },
					exhaustion: "overage",
					evidence,
				};
	const scenario = parseQuoteScenario({
		action: "dispatch",
		at,
		horizon: request.horizon ?? runnerQuoteHorizon(request),
		catalog: {
			schema: "hobo.pricing.catalog/v1",
			products: [
				{
					id: model.id,
					providerId: model.provider,
					meters: [
						model.billing === "per-minute-ceil"
							? { ...MINUTE_METER, rounding: WHOLE_MINUTE_CEILING }
							: MINUTE_METER,
					],
				},
			],
			rateCards: [
				{
					id: rateCardId,
					version: observedAt.slice(0, 10),
					currency: USD,
					effective: interval,
					charges: [
						...(model.monthlyFeeUsd === undefined
							? []
							: [
									{
										base: {
											id: "plan",
											invoiceBehavior: "itemized",
										},
										fixed: {
											cadence: "monthly",
											timing: "advance",
											amount: { decimal: model.monthlyFeeUsd, currency: USD },
											quantityDimension: PLAN,
											proration: "none",
										},
									},
								]),
						{
							base: {
								id: "usage",
								fallback: false,
								invoiceBehavior: "itemized",
							},
							usage: {
								dimension: RUNNER_MINUTE,
								timing: "arrears",
								perUnit: { decimal: model.usdPerMinute, currency: USD },
							},
						},
					],
				},
			],
			allowances: allowance === undefined ? [] : [allowance],
		},
		state: {
			schema: "hobo.pricing/v1",
			view: "commercial-state",
			tenantId: request.tenantId,
			seq: "1",
			asOf: at,
			agreements: [
				{
					id: model.id,
					tenantId: request.tenantId,
					providerAccountRef: model.id,
					productId: model.id,
					rateSchedule: [{ rateCardId, effective: interval }],
					status: "active",
					term: interval,
					billingPeriod: {
						interval: "monthly",
						anchor: periodStart,
						timeZone: "UTC",
					},
					quantities: { [PLAN]: state.subscribed ? "1" : "0" },
					cancellation: {
						allowed: false,
						refund: "none",
						fee: { decimal: "0", currency: USD },
					},
					evidence,
				},
			],
			allowances:
				allowance === undefined
					? []
					: [
							{
								grant: allowance,
								remaining: {
									decimal:
										state.allowanceRemainingMinutes ??
										model.monthlyFreeMinutes ??
										"0",
									unit: "minute",
								},
								used: { decimal: "0", unit: "minute" },
							},
						],
			completeness: "complete",
			observations: [
				{
					source: model.evidence.source,
					observedAt,
					validUntil,
					detail: model.evidence.note,
				},
			],
		},
		candidate: [
			{
				productRef: model.id,
				agreementRef: model.id,
				direction: "add",
				quantities: state.subscribed
					? model.monthlyFeeUsd === undefined
						? {}
						: { [PLAN]: "0" }
					: { [PLAN]: "1" },
				usage: [
					{
						dimension: RUNNER_MINUTE,
						quantity: { decimal: String(request.minutes), unit: "minute" },
						observedAt: at,
					},
				],
			},
		],
		options: {
			allowNewProviderAgreement: false,
			allowCancellation: false,
			amortization: "provider-actual",
			allocationConvention: "marginal-consume",
		},
	});
	if (
		scenario === undefined ||
		scenario.catalog === undefined ||
		scenario.state === undefined
	)
		throw new TypeError(`runner model ${model.id} is not a pricing scenario`);
	scenario.catalog.catalogHash = catalogHashOf(scenario.catalog);
	scenario.pricingCatalogHash = scenario.catalog.catalogHash;
	scenario.state.stateHash = stateHashOf(scenario.state);
	return scenario;
}
