import { create } from "@bufbuild/protobuf";
import {
	bandCost,
	packageCost,
	prorate,
	settle,
} from "@hobo/economics-calculator";
import {
	type ChargeComponent,
	type CommitmentAmount,
	CommitmentAmountSchema,
	type Consumption,
	ConsumptionSchema,
	type CreditValue,
	CreditValueSchema,
	type FinancialStateView,
	type MeterDefinition,
	type Money,
	MoneySchema,
	type NewObligation,
	type ProjectedWaste,
	ProjectedWasteSchema,
	type ProviderAgreement,
	type Quantity,
	QuantitySchema,
	type QuoteLine,
	QuoteLineSchema,
	type QuoteScenario,
	type RateCard,
	type RemainingHeadroom,
	RemainingHeadroomSchema,
	type Rounding,
	type TieredPrice,
	type UsageMeasurement,
	type WorkloadDelta,
} from "./_generated/pricing_pb.js";
import { hasBaselineCharges } from "./agreement-status.js";
import {
	chargeSelectorValue,
	resolveAgreement,
	resolveProduct,
	resolveRateCard,
	selectChargeComponents,
} from "./catalog.js";
import {
	type AgreementCalendar,
	commitmentBucket,
} from "./commitment-bucket.js";
import {
	addDecimal,
	compareDecimal,
	DECIMAL_ZERO,
	type Decimal,
	decimalFromBigInt,
	formatDecimal,
	maxDecimal,
	minDecimal,
	multiplyDecimal,
	parseDecimal,
	roundDecimalToMultiple,
	subtractDecimal,
} from "./decimal.js";
import { hasExplicitFixedQuantity } from "./fixed-charge-coverage.js";
import { codeUnitPricingOrder as order } from "./ordering.js";
import { PricingFault, scopeMatches, workingState } from "./state.js";
import { utcPricingTimeOrder as timeOrder } from "./time-order.js";
import { convertQuantity } from "./units.js";

export type RatedSnapshot = {
	readonly currency: string;
	readonly billed: Money;
	readonly effective: Money;
	readonly workloadAllocated: Money;
	readonly dueNow: Money;
	readonly nominalAtListRate: Money;
	readonly lines: readonly QuoteLine[];
	readonly consumption: readonly Consumption[];
	readonly remainingHeadroom: readonly RemainingHeadroom[];
	readonly projectedWaste: readonly ProjectedWaste[];
	readonly newObligations: readonly NewObligation[];
};

type MutableLine = {
	chargeId: string;
	agreementRef: string;
	productRef: string;
	rateCardId: string;
	dimension: string;
	quantity: Quantity;
	unitPrice: Money;
	billed: Decimal;
	effective: Decimal;
	workloadAllocated: Decimal;
	dueNow: Decimal;
	category: string;
	grantIds: string[];
	commitmentIds: string[];
};

function requiredDecimal(value: string, path: string): Decimal {
	const parsed = parseDecimal(value);
	if (parsed === undefined) {
		throw new PricingFault(
			"INVALID_PRICING_INPUT",
			`${path} is not an exact decimal string`,
		);
	}
	return parsed;
}

function moneyDecimal(money: Money | undefined, path: string): Decimal {
	if (money === undefined) {
		throw new PricingFault("INVALID_PRICING_INPUT", `${path} is missing`);
	}
	return requiredDecimal(money.decimal, path);
}

function requireCurrency(
	money: Money | undefined,
	currency: string,
	path: string,
): Money {
	if (money === undefined || money.currency !== currency) {
		throw new PricingFault("CROSS_CURRENCY", `${path} must use ${currency}`);
	}
	return money;
}

function moneyOf(value: Decimal, currency: string): Money {
	return create(MoneySchema, { decimal: formatDecimal(value), currency });
}

function quantityOf(value: Decimal, unit: string): Quantity {
	return create(QuantitySchema, { decimal: formatDecimal(value), unit });
}

function quantityDecimal(
	quantity: Quantity | undefined,
	path: string,
): Decimal {
	if (quantity === undefined) {
		throw new PricingFault("INVALID_PRICING_INPUT", `${path} is missing`);
	}
	const value = requiredDecimal(quantity.decimal, path);
	if (compareDecimal(value, DECIMAL_ZERO) < 0) {
		throw new PricingFault(
			"INVALID_PRICING_INPUT",
			`${path} cannot be negative`,
		);
	}
	return value;
}

function creditMoney(value: CreditValue | undefined, path: string): Money {
	if (value?.value.case !== "money") {
		throw new PricingFault(
			"PRICING_MODEL_UNSUPPORTED",
			`${path} must be money for spend rating`,
		);
	}
	return value.value.value;
}

function commitmentMoney(
	value: CommitmentAmount | undefined,
	path: string,
): Money {
	if (value?.value.case !== "money") {
		throw new PricingFault(
			"PRICING_MODEL_UNSUPPORTED",
			`${path} must be money for spend rating`,
		);
	}
	return value.value.value;
}

function roundQuantity(
	quantity: Quantity,
	rounding: Rounding | undefined,
): Quantity {
	if (rounding === undefined) return quantity;
	const value = quantityDecimal(quantity, "rounding quantity");
	const multiple = requiredDecimal(rounding.multiple, "rounding.multiple");
	if (
		(rounding.mode !== "ceil" &&
			rounding.mode !== "floor" &&
			rounding.mode !== "half-up") ||
		!new Set(["event", "period"]).has(rounding.scope)
	) {
		throw new PricingFault(
			"PRICING_MODEL_UNSUPPORTED",
			"unknown rounding rule",
		);
	}
	const rounded = roundDecimalToMultiple(value, multiple, rounding.mode);
	if (rounded === undefined) {
		throw new PricingFault(
			"INVALID_PRICING_INPUT",
			"rounding multiple must be positive",
		);
	}
	return quantityOf(rounded, quantity.unit);
}

function aggregateMeasurements(
	meter: MeterDefinition,
	entries: readonly { delta: WorkloadDelta; measurement: UsageMeasurement }[],
): Quantity {
	if (meter.aggregation === "unique-count") {
		if (entries.some((entry) => entry.delta.direction === "remove"))
			throw new PricingFault(
				"PRICING_MODEL_UNSUPPORTED",
				"unique-count removal requires source multiplicity",
			);
		const values = new Set<string>();
		for (const entry of entries) {
			for (const value of entry.measurement.uniqueValues) {
				if (entry.delta.direction === "add") values.add(value);
				else if (entry.delta.direction === "remove") values.delete(value);
				else
					throw new PricingFault(
						"INVALID_PRICING_INPUT",
						"unknown workload direction",
					);
			}
		}
		const quantity = quantityOf(
			decimalFromBigInt(BigInt(values.size)),
			meter.unit,
		);
		if (meter.rounding === undefined) return quantity;
		if (meter.rounding.scope === "event") {
			const multiple = requiredDecimal(
				meter.rounding.multiple,
				"rounding.multiple",
			);
			if (compareDecimal(multiple, decimalFromBigInt(1n)) !== 0)
				throw new PricingFault(
					"PRICING_MODEL_UNSUPPORTED",
					"unique-count event rounding requires a unit multiple",
				);
		}
		return roundQuantity(quantity, meter.rounding);
	}
	if (
		meter.aggregation !== "sum" &&
		entries.some((entry) => entry.delta.direction === "remove")
	) {
		throw new PricingFault(
			"PRICING_MODEL_UNSUPPORTED",
			`${meter.aggregation} meters do not support removal`,
		);
	}
	const roundedEntries = entries.map((entry) => {
		if (entry.measurement.dimension !== meter.dimension) {
			throw new PricingFault(
				"INVALID_PRICING_INPUT",
				"measurement dimension mismatch",
			);
		}
		const converted = convertQuantity(entry.measurement.quantity, meter.unit);
		if (converted === undefined) {
			throw new PricingFault(
				"UNIT_CONVERSION_UNSUPPORTED",
				`cannot convert measurement to ${meter.unit}`,
			);
		}
		return {
			entry,
			quantity:
				meter.rounding?.scope === "event"
					? roundQuantity(converted, meter.rounding)
					: converted,
		};
	});
	let aggregate: Quantity;
	if (meter.aggregation === "latest") {
		const latest = [...roundedEntries].sort((left, right) =>
			timeOrder(
				right.entry.measurement.observedAt,
				left.entry.measurement.observedAt,
			),
		)[0];
		if (latest !== undefined) {
			const value = quantityDecimal(latest.quantity, "latest quantity");
			if (
				roundedEntries.some(
					(entry) =>
						timeOrder(
							entry.entry.measurement.observedAt,
							latest.entry.measurement.observedAt,
						) === 0 &&
						compareDecimal(
							quantityDecimal(entry.quantity, "latest quantity"),
							value,
						) !== 0,
				)
			)
				throw new PricingFault(
					"PRICING_MODEL_UNSUPPORTED",
					"latest measurements conflict at the same instant",
				);
		}
		aggregate = latest?.quantity ?? quantityOf(DECIMAL_ZERO, meter.unit);
	} else if (meter.aggregation === "max") {
		aggregate =
			roundedEntries.reduce<Quantity | undefined>(
				(current, entry) =>
					current === undefined ||
					compareDecimal(
						quantityDecimal(entry.quantity, "max quantity"),
						quantityDecimal(current, "max quantity"),
					) > 0
						? entry.quantity
						: current,
				undefined,
			) ?? quantityOf(DECIMAL_ZERO, meter.unit);
	} else if (meter.aggregation === "sum") {
		let total = DECIMAL_ZERO;
		for (const { entry, quantity } of roundedEntries) {
			const value = quantityDecimal(quantity, "sum quantity");
			total =
				entry.delta.direction === "add"
					? addDecimal(total, value)
					: entry.delta.direction === "remove"
						? subtractDecimal(total, value)
						: (() => {
								throw new PricingFault(
									"INVALID_PRICING_INPUT",
									"unknown workload direction",
								);
							})();
		}
		if (compareDecimal(total, DECIMAL_ZERO) < 0) {
			throw new PricingFault(
				"INVALID_PRICING_INPUT",
				"workload quantity is negative",
			);
		}
		aggregate = quantityOf(total, meter.unit);
	} else {
		throw new PricingFault(
			"PRICING_MODEL_UNSUPPORTED",
			`unknown aggregation ${meter.aggregation}`,
		);
	}
	return meter.rounding?.scope === "period"
		? roundQuantity(aggregate, meter.rounding)
		: aggregate;
}

function consumeAllowances(
	state: FinancialStateView,
	agreement: ProviderAgreement,
	rateCard: RateCard,
	chargeId: string,
	dimension: string,
	quantity: Quantity,
	consumption: Consumption[],
) {
	let remaining = quantityDecimal(quantity, "charge quantity");
	const grantIds: string[] = [];
	let blockUsage = false;
	for (const allowance of state.allowances) {
		const grant = allowance.grant;
		if (
			grant === undefined ||
			!scopeMatches(
				grant.scope,
				agreement.productId,
				rateCard.id,
				chargeId,
				dimension,
			)
		) {
			continue;
		}
		blockUsage ||= grant.exhaustion === "block-usage";
		const converted = convertQuantity(allowance.remaining, quantity.unit);
		if (converted === undefined) {
			throw new PricingFault(
				"UNIT_CONVERSION_UNSUPPORTED",
				`allowance ${grant.id} unit mismatch`,
			);
		}
		const available = quantityDecimal(
			converted,
			`allowance.${grant.id}.remaining`,
		);
		const consumed = minDecimal(remaining, available);
		if (compareDecimal(consumed, DECIMAL_ZERO) === 0) continue;
		remaining = subtractDecimal(remaining, consumed);
		allowance.remaining = quantityOf(
			subtractDecimal(available, consumed),
			quantity.unit,
		);
		grantIds.push(grant.id);
		consumption.push(
			create(ConsumptionSchema, {
				sourceId: grant.id,
				kind: "allowance",
				dimension,
				quantity: quantityOf(consumed, quantity.unit),
			}),
		);
		if (compareDecimal(remaining, DECIMAL_ZERO) === 0) break;
	}
	if (blockUsage && compareDecimal(remaining, DECIMAL_ZERO) > 0) {
		throw new PricingFault(
			"USAGE_LIMIT_EXCEEDED",
			"hard allowance is exhausted",
		);
	}
	return { quantity: quantityOf(remaining, quantity.unit), grantIds };
}

function unitPriceOf(
	charge: RateCard["charges"][number],
	currency: string,
): Money {
	if (charge.variant.case === "fixed") {
		return requireCurrency(
			charge.variant.value.amount,
			currency,
			"fixed amount",
		);
	}
	if (
		charge.variant.case === "usage" &&
		charge.variant.value.price.case === "perUnit"
	) {
		return charge.variant.value.price.value;
	}
	return create(MoneySchema, { decimal: "0", currency });
}

function priceUsage(
	charge: RateCard["charges"][number],
	quantity: Quantity,
	currency: string,
): Decimal {
	if (charge.variant.case !== "usage") {
		throw new PricingFault(
			"INVALID_PRICING_INPUT",
			"usage price requires a usage charge",
		);
	}
	const value = quantityDecimal(quantity, "priced quantity");
	const price = charge.variant.value.price;
	if (price.case === "perUnit") {
		requireCurrency(price.value, currency, "per-unit price");
		return multiplyDecimal(value, moneyDecimal(price.value, "per-unit price"));
	}
	if (price.case === "package") {
		const packagePrice = price.value;
		requireCurrency(packagePrice.packageAmount, currency, "package amount");
		const size = requiredDecimal(packagePrice.packageSize, "package size");
		const mode = packagePrice.rounding?.mode;
		const cost = packageCost(
			value,
			size,
			moneyDecimal(packagePrice.packageAmount, "package amount"),
			mode === "floor" || mode === "half-up" ? mode : "ceil",
		);
		if (!cost)
			throw new PricingFault("INVALID_PRICING_INPUT", "invalid package size");
		return cost;
	}
	if (price.case === "graduated" || price.case === "volume") {
		return priceTiers(price.value, value, currency, price.case);
	}
	throw new PricingFault(
		"PRICING_MODEL_UNSUPPORTED",
		"usage charge has no supported price",
	);
}

function priceTiers(
	tiered: TieredPrice,
	quantity: Decimal,
	currency: string,
	mode: "graduated" | "volume",
): Decimal {
	const tiers = [...tiered.tiers].sort((left, right) =>
		compareDecimal(
			requiredDecimal(left.from, "tier.from"),
			requiredDecimal(right.from, "tier.from"),
		),
	);
	if (tiers.length === 0)
		throw new PricingFault("INVALID_PRICING_INPUT", "tier list is empty");
	const last = tiers[tiers.length - 1];
	if (
		mode === "graduated" &&
		last?.to !== undefined &&
		compareDecimal(quantity, requiredDecimal(last.to, "tier.to")) > 0
	)
		throw new PricingFault(
			"RATE_CARD_NOT_FOUND",
			"quantity is outside graduated tiers",
		);
	let total = DECIMAL_ZERO;
	for (const [index, tier] of tiers.entries()) {
		const from = requiredDecimal(tier.from, "tier.from");
		const next = tiers[index + 1];
		const to =
			tier.to === undefined
				? next === undefined
					? undefined
					: requiredDecimal(next.from, "tier.from")
				: requiredDecimal(tier.to, "tier.to");
		requireCurrency(tier.flatAmount, currency, "tier flat amount");
		requireCurrency(tier.unitAmount, currency, "tier unit amount");
		const cost = bandCost(
			mode,
			quantity,
			from,
			to,
			moneyDecimal(tier.flatAmount, "tier flat amount"),
			moneyDecimal(tier.unitAmount, "tier unit amount"),
		);
		if (cost === undefined) continue;
		if (mode === "volume") return cost;
		total = addDecimal(total, cost);
	}
	if (mode === "volume")
		throw new PricingFault(
			"RATE_CARD_NOT_FOUND",
			"quantity is outside volume tiers",
		);
	return total;
}

function applyCommitments(
	state: FinancialStateView,
	agreement: ProviderAgreement,
	rateCard: RateCard,
	lines: MutableLine[],
	consumption: Consumption[],
	scenario: QuoteScenario,
): void {
	for (const line of lines) {
		for (const commitmentState of state.commitments) {
			const commitment = commitmentState.commitment;
			if (
				commitment === undefined ||
				!scopeMatches(
					commitment.scope,
					agreement.productId,
					rateCard.id,
					line.chargeId,
					line.dimension,
				)
			) {
				continue;
			}
			if (
				commitment.kind !== "spend" ||
				commitment.amortization !== "provider-actual" ||
				commitment.payment !== "upfront" ||
				scenario.options?.amortization !== "provider-actual"
			) {
				throw new PricingFault(
					"PRICING_MODEL_UNSUPPORTED",
					`commitment ${commitment.id} terms are unsupported`,
				);
			}
			const remainingMoney = commitmentMoney(
				commitmentState.remaining,
				"commitment remaining",
			);
			requireCurrency(
				remainingMoney,
				rateCard.currency,
				"commitment remaining",
			);
			const available = moneyDecimal(remainingMoney, "commitment remaining");
			const consumed = minDecimal(line.billed, available);
			if (compareDecimal(consumed, DECIMAL_ZERO) === 0) continue;
			const paid = settle(line, available);
			line.billed = paid.billed;
			line.dueNow = paid.dueNow;
			line.effective = paid.effective;
			commitmentState.remaining = create(CommitmentAmountSchema, {
				value: {
					case: "money",
					value: moneyOf(paid.remaining, rateCard.currency),
				},
			});
			line.commitmentIds.push(commitment.id);
			consumption.push(
				create(ConsumptionSchema, {
					sourceId: commitment.id,
					kind: "commitment",
					dimension: line.dimension,
					quantity: quantityOf(consumed, rateCard.currency),
				}),
			);
		}
	}
}

function applyCredits(
	state: FinancialStateView,
	agreement: ProviderAgreement,
	rateCard: RateCard,
	lines: MutableLine[],
	consumption: Consumption[],
): void {
	for (const line of lines) {
		for (const creditState of state.credits) {
			const grant = creditState.grant;
			if (
				grant === undefined ||
				!scopeMatches(
					grant.scope,
					agreement.productId,
					rateCard.id,
					line.chargeId,
					line.dimension,
				)
			)
				continue;
			if (
				grant.derivedFrom !== undefined &&
				grant.economicBasis?.kind === "face-value"
			) {
				throw new PricingFault(
					"INVALID_PRICING_INPUT",
					`derived credit ${grant.id} has nonzero basis`,
				);
			}
			const remainingMoney = creditMoney(
				creditState.remaining,
				"credit remaining",
			);
			requireCurrency(remainingMoney, rateCard.currency, "credit remaining");
			const face = creditMoney(grant.faceValue, "credit face value");
			requireCurrency(face, rateCard.currency, "credit face value");
			const faceTotal = moneyDecimal(face, "credit face value");
			const available = moneyDecimal(remainingMoney, "credit remaining");
			const consumed = minDecimal(line.billed, available);
			if (compareDecimal(consumed, DECIMAL_ZERO) === 0) continue;
			let basis = DECIMAL_ZERO;
			if (grant.economicBasis?.kind === "face-value") basis = consumed;
			if (grant.economicBasis?.kind === "acquisition") {
				const acquisition = grant.economicBasis.acquisitionAmount;
				requireCurrency(acquisition, rateCard.currency, "credit acquisition");
				const allocated = prorate(
					consumed,
					moneyDecimal(acquisition, "credit acquisition"),
					faceTotal,
				);
				if (allocated === undefined)
					throw new PricingFault(
						"INVALID_PRICING_INPUT",
						"credit face value is zero",
					);
				basis = allocated;
			}
			if (
				grant.economicBasis?.kind !== "zero" &&
				grant.economicBasis?.kind !== "face-value" &&
				grant.economicBasis?.kind !== "acquisition"
			) {
				throw new PricingFault(
					"PRICING_MODEL_UNSUPPORTED",
					`credit ${grant.id} basis is unsupported`,
				);
			}
			requireCurrency(
				creditState.remainingBasis,
				rateCard.currency,
				"remaining basis",
			);
			const availableBasis = moneyDecimal(
				creditState.remainingBasis,
				"remaining basis",
			);
			if (compareDecimal(basis, availableBasis) > 0)
				throw new PricingFault(
					"INVALID_PRICING_INPUT",
					`credit ${grant.id} does not have enough remaining basis`,
				);
			const paid = settle(line, available, basis);
			line.billed = paid.billed;
			line.dueNow = paid.dueNow;
			line.effective = paid.effective;
			creditState.remaining = create(CreditValueSchema, {
				value: {
					case: "money",
					value: moneyOf(paid.remaining, rateCard.currency),
				},
			});
			creditState.remainingBasis = moneyOf(
				maxDecimal(subtractDecimal(availableBasis, basis), DECIMAL_ZERO),
				rateCard.currency,
			);
			line.grantIds.push(grant.id);
			consumption.push(
				create(ConsumptionSchema, {
					sourceId: grant.id,
					kind: "credit",
					dimension: line.dimension,
					quantity: quantityOf(consumed, rateCard.currency),
				}),
			);
		}
	}
}

function fixedQuantity(
	fixed: RateCard["charges"][number],
	workloads: readonly WorkloadDelta[],
	agreement: ProviderAgreement,
): Quantity {
	if (fixed.variant.case !== "fixed")
		return quantityOf(decimalFromBigInt(1n), "agreement");
	const dimension = fixed.variant.value.quantityDimension;
	if (dimension === undefined)
		return quantityOf(decimalFromBigInt(1n), "agreement");
	let total = requiredDecimal(
		agreement.quantities[dimension] ?? "0",
		`agreement quantity ${dimension}`,
	);
	for (const workload of workloads) {
		const delta = requiredDecimal(
			workload.quantities[dimension] ?? "0",
			`workload quantity ${dimension}`,
		);
		total =
			workload.direction === "add"
				? addDecimal(total, delta)
				: workload.direction === "remove"
					? subtractDecimal(total, delta)
					: (() => {
							throw new PricingFault(
								"INVALID_PRICING_INPUT",
								"unknown workload direction",
							);
						})();
	}
	if (compareDecimal(total, DECIMAL_ZERO) < 0)
		throw new PricingFault(
			"INVALID_PRICING_INPUT",
			"fixed quantity is negative",
		);
	return quantityOf(total, dimension);
}

function finalizeLine(line: MutableLine, currency: string): QuoteLine {
	return create(QuoteLineSchema, {
		chargeId: line.chargeId,
		agreementRef: line.agreementRef,
		productRef: line.productRef,
		description: line.dimension,
		quantity: line.quantity,
		unitPrice: line.unitPrice,
		billed: moneyOf(line.billed, currency),
		effective: moneyOf(line.effective, currency),
		dueNow: moneyOf(line.dueNow, currency),
		category: line.category,
		grantIds: [...new Set(line.grantIds)].sort(),
		commitmentIds: [...new Set(line.commitmentIds)].sort(),
	});
}

export function rateSnapshot(
	scenario: QuoteScenario,
	workloads: readonly WorkloadDelta[],
): RatedSnapshot {
	const stateView = scenario.state;
	const catalog = scenario.catalog;
	if (stateView === undefined || catalog === undefined) {
		throw new PricingFault(
			"INCOMPLETE_FINANCIAL_STATE",
			"state and catalog are required",
		);
	}
	const state = workingState(stateView);
	const lines: MutableLine[] = [];
	const consumption: Consumption[] = [];
	let nominal = DECIMAL_ZERO;
	let currency = "";
	const calendars: AgreementCalendar[] = [];
	const agreementIds = new Set([
		...state.agreements
			.filter((agreement) => hasBaselineCharges(agreement.status))
			.map((agreement) => agreement.id),
		...workloads.map((workload) => workload.agreementRef),
	]);
	for (const agreementRef of [...agreementIds].sort()) {
		const agreement = resolveAgreement(state.agreements, agreementRef);
		const product = resolveProduct(catalog, agreement.productId);
		const rateCard = resolveRateCard(
			catalog,
			agreement,
			scenario.at,
			scenario.horizon,
		);
		if (
			rateCard.charges.some(
				(charge) =>
					charge.variant.case === "fixed" &&
					charge.variant.value.cadence !== "once" &&
					charge.variant.value.cadence !== agreement.billingPeriod?.interval,
			)
		)
			throw new PricingFault(
				"PRICING_MODEL_UNSUPPORTED",
				"fixed charge cadence must match the agreement billing period",
			);
		calendars.push({
			productId: agreement.productId,
			card: rateCard,
			period: agreement.billingPeriod,
		});
		if (currency === "") currency = rateCard.currency;
		if (currency !== rateCard.currency)
			throw new PricingFault(
				"CROSS_CURRENCY",
				"all charges must share one currency",
			);
		const agreementWorkloads = workloads.filter(
			(workload) => workload.agreementRef === agreementRef,
		);
		if (
			agreementWorkloads.some(
				(workload) => workload.productRef !== agreement.productId,
			)
		)
			throw new PricingFault(
				"INVALID_PRICING_INPUT",
				`workload product does not match agreement ${agreementRef}`,
			);
		const dimensions = new Set<string>();
		for (const meter of product.meters) {
			if (!meter.dimension || !meter.unit || dimensions.has(meter.dimension))
				throw new PricingFault(
					"INVALID_PRICING_INPUT",
					"meter dimensions and units must be present and unique",
				);
			dimensions.add(meter.dimension);
		}
		for (const delta of agreementWorkloads)
			for (const measurement of delta.usage)
				if (!dimensions.has(measurement.dimension))
					throw new PricingFault(
						"RATE_CARD_NOT_FOUND",
						`no meter for ${measurement.dimension}`,
					);
		const contexts: readonly (WorkloadDelta | undefined)[] =
			agreementWorkloads.length > 0 ? agreementWorkloads : [undefined];
		if (
			rateCard.charges.some(
				(charge) =>
					charge.variant.case === "fixed" &&
					Object.keys(charge.base?.selectors ?? {}).some((key) =>
						contexts.some(
							(context) =>
								chargeSelectorValue(context, key, undefined) === undefined,
						),
					),
			)
		)
			throw new PricingFault(
				"PRICING_FIXED_SELECTOR_UNAVAILABLE",
				`agreement ${agreementRef} needs explicit workload selectors for fixed charges`,
			);
		const fixedGroups = new Map<ChargeComponent, WorkloadDelta[]>();
		for (const context of contexts) {
			for (const charge of selectChargeComponents(
				rateCard,
				context,
				undefined,
				"fixed",
			)) {
				const group = fixedGroups.get(charge) ?? [];
				if (context !== undefined) group.push(context);
				fixedGroups.set(charge, group);
			}
		}
		const fixedEntries = [...fixedGroups.entries()].sort(([left], [right]) =>
			order(left.base?.id ?? "", right.base?.id ?? ""),
		);
		for (const [charge, matchingWorkloads] of fixedEntries) {
			if (charge.variant.case !== "fixed" || charge.base === undefined)
				continue;
			if (charge.variant.value.proration !== "none")
				throw new PricingFault(
					"PRICING_MODEL_UNSUPPORTED",
					"proration is not supported in batch 1",
				);
			if (!hasExplicitFixedQuantity(charge, agreement, matchingWorkloads))
				throw new PricingFault(
					"PRICING_FIXED_QUANTITY_UNAVAILABLE",
					`fixed charge ${charge.base.id} needs explicit agreement and workload quantities`,
				);
			const quantity = fixedQuantity(charge, matchingWorkloads, agreement);
			const amount = charge.variant.value.amount;
			requireCurrency(amount, currency, "fixed amount");
			const unit = moneyDecimal(amount, "fixed amount");
			const billed = multiplyDecimal(
				quantityDecimal(quantity, "fixed quantity"),
				unit,
			);
			nominal = addDecimal(nominal, billed);
			lines.push({
				chargeId: charge.base.id,
				agreementRef,
				productRef: agreement.productId,
				rateCardId: rateCard.id,
				dimension: charge.variant.value.quantityDimension ?? "agreement",
				quantity,
				unitPrice: unitPriceOf(charge, currency),
				billed,
				effective: billed,
				workloadAllocated: billed,
				dueNow:
					charge.variant.value.timing === "advance" ? billed : DECIMAL_ZERO,
				category: "purchase",
				grantIds: [],
				commitmentIds: [],
			});
		}
		for (const meter of [...product.meters].sort((left, right) =>
			order(left.dimension, right.dimension),
		)) {
			type MeterEntry = { delta: WorkloadDelta; measurement: UsageMeasurement };
			const usageGroups = new Map<ChargeComponent, MeterEntry[]>();
			for (const context of agreementWorkloads) {
				const selectedEntries = context.usage
					.filter((measurement) => measurement.dimension === meter.dimension)
					.map((measurement) => ({ delta: context, measurement }));
				if (selectedEntries.length === 0) continue;
				const charges = selectChargeComponents(
					rateCard,
					context,
					meter.dimension,
					"usage",
				);
				if (charges.length === 0)
					throw new PricingFault(
						"RATE_CARD_NOT_FOUND",
						`no charge for ${meter.dimension}`,
					);
				for (const charge of charges)
					usageGroups.set(charge, [
						...(usageGroups.get(charge) ?? []),
						...selectedEntries,
					]);
			}
			const usageEntries = [...usageGroups.entries()].sort(([left], [right]) =>
				order(left.base?.id ?? "", right.base?.id ?? ""),
			);
			for (const [charge, selectedEntries] of usageEntries) {
				if (charge.variant.case !== "usage" || charge.base === undefined)
					continue;
				const measured = aggregateMeasurements(meter, selectedEntries);
				const allowance = consumeAllowances(
					state,
					agreement,
					rateCard,
					charge.base.id,
					meter.dimension,
					measured,
					consumption,
				);
				const billed = priceUsage(charge, allowance.quantity, currency);
				nominal = addDecimal(nominal, priceUsage(charge, measured, currency));
				lines.push({
					chargeId: charge.base.id,
					agreementRef,
					productRef: agreement.productId,
					rateCardId: rateCard.id,
					dimension: meter.dimension,
					quantity: allowance.quantity,
					unitPrice: unitPriceOf(charge, currency),
					billed,
					effective: billed,
					workloadAllocated: billed,
					dueNow:
						charge.variant.value.timing === "advance" ? billed : DECIMAL_ZERO,
					category: "usage",
					grantIds: allowance.grantIds,
					commitmentIds: [],
				});
			}
		}
		const agreementLines = lines.filter(
			(line) => line.agreementRef === agreementRef,
		);
		if (
			agreementLines.some(
				(line) => compareDecimal(line.billed, DECIMAL_ZERO) < 0,
			)
		)
			throw new PricingFault(
				"INVALID_PRICING_INPUT",
				"gross charge cannot be negative",
			);
		applyCommitments(
			state,
			agreement,
			rateCard,
			agreementLines,
			consumption,
			scenario,
		);
		applyCredits(state, agreement, rateCard, agreementLines, consumption);
	}
	const finalized = lines.map((line) => finalizeLine(line, currency));
	const total = (select: (line: MutableLine) => Decimal) =>
		lines.reduce((sum, line) => addDecimal(sum, select(line)), DECIMAL_ZERO);
	const remainingHeadroom: RemainingHeadroom[] = [
		...state.allowances.map((allowance) => {
			if (allowance.remaining === undefined) {
				throw new PricingFault(
					"INCOMPLETE_FINANCIAL_STATE",
					"allowance remaining is missing",
				);
			}
			return create(RemainingHeadroomSchema, {
				sourceId: allowance.grant?.id ?? "",
				dimension:
					allowance.grant?.scope?.dimensions[0] ?? allowance.remaining.unit,
				quantity: allowance.remaining,
			});
		}),
		...state.credits.map((credit) =>
			create(RemainingHeadroomSchema, {
				sourceId: credit.grant?.id ?? "",
				dimension: "credit",
				quantity: quantityOf(
					moneyDecimal(
						creditMoney(credit.remaining, "remaining credit"),
						"remaining credit",
					),
					currency,
				),
			}),
		),
		...state.commitments.map((commitment) =>
			create(RemainingHeadroomSchema, {
				sourceId: commitment.commitment?.id ?? "",
				dimension: "commitment",
				quantity: quantityOf(
					moneyDecimal(
						commitmentMoney(commitment.remaining, "remaining commitment"),
						"remaining commitment",
					),
					currency,
				),
			}),
		),
	].sort((left, right) => order(left.sourceId, right.sourceId));
	const projectedWaste: ProjectedWaste[] = [];
	for (const { commitment, remaining } of state.commitments) {
		if (!commitment)
			throw new PricingFault(
				"INCOMPLETE_FINANCIAL_STATE",
				"commitment is missing",
			);
		const bucket = commitmentBucket(
			commitment,
			calendars,
			scenario,
			state.asOf,
		);
		if (!bucket) continue;
		requireCurrency(
			commitmentMoney(remaining, "commitment remaining"),
			currency,
			"commitment remaining",
		);
		projectedWaste.push(
			create(ProjectedWasteSchema, {
				commitmentId: commitment.id,
				bucketStart: new Date(bucket.start).toISOString(),
				bucketEnd: new Date(bucket.end).toISOString(),
				amount: remaining,
			}),
		);
	}
	return {
		currency,
		billed: moneyOf(
			total((line) => line.billed),
			currency,
		),
		effective: moneyOf(
			total((line) => line.effective),
			currency,
		),
		workloadAllocated: moneyOf(
			total((line) => line.workloadAllocated),
			currency,
		),
		dueNow: moneyOf(
			total((line) => line.dueNow),
			currency,
		),
		nominalAtListRate: moneyOf(nominal, currency),
		lines: finalized,
		consumption,
		remainingHeadroom,
		projectedWaste,
		newObligations: [],
	};
}
