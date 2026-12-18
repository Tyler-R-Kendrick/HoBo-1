import { parsePlacementComparison } from "./_generated/cue/data_models/parse.js";
import type {
	PlacementComparison,
	PlacementTerms,
} from "./_generated/cue/data_models/types.js";
import {
	addDecimal as add,
	compareDecimal as compare,
	type Decimal,
	decimalFromBigInt,
	formatDecimal as fmt,
	minDecimal,
	multiplyDecimal as mul,
	roundDecimalToMultiple,
	subtractDecimal as subtract,
	DECIMAL_ZERO as zero,
} from "./decimal.js";
import { active } from "./funding.js";
import { amount } from "./rates.js";

export type { PlacementComparison, PlacementTerms };

function disqualifications(input: PlacementComparison, terms: PlacementTerms) {
	const missing = (input.requiredFeatures ?? []).filter(
		(item) => !terms.features?.includes(item),
	);
	return [
		terms.currency !== input.currency && "currency",
		terms.region !== input.region && "region",
		!input.accounts?.includes(terms.account) && "account",
		input.needsPrivateNetwork && !terms.privateNetwork && "private-network",
		terms.maxServices < input.services && "service-count",
		terms.maxCpuMilli < input.cpuMilliPerService && "per-service-cpu",
		terms.maxMemoryMib < input.memoryMibPerService && "per-service-memory",
		terms.quotedDay > input.startDay && "future-quote",
		terms.validUntilDay <= input.startDay && "expired-quote",
		...missing.map((item) => `feature:${item}`),
	].filter((r): r is string => r !== false);
}

function price(input: PlacementComparison, terms: PlacementTerms) {
	const { choice, credit } = terms;
	const paused = choice === "pause",
		moving = choice === "move";
	const missing: string[] = [];
	function rate(name: string, price: string | undefined, volume: string) {
		const quantity = amount(volume);
		if (!quantity.coefficient) return zero;
		if (price === undefined) {
			missing.push(name);
			return zero;
		}
		return mul(amount(price), quantity);
	}
	const lines = {
		hosting: rate("service-day", terms.serviceDay, String(input.services)),
		disk: rate("disk", terms.diskGibDay, input.retainedGib),
		backups: rate("backup", terms.backupGibDay, input.backupGib),
		network: rate(
			"egress",
			terms.egressGib,
			paused ? "0" : input.dailyEgressGib,
		),
		builds: rate(
			"build-minute",
			terms.buildMinute,
			paused ? "0" : input.dailyBuildMinutes,
		),
	};
	const daily = Object.values(lines).reduce(add, zero);
	const transfer = rate(
		"transfer",
		terms.transferGib,
		moving ? input.migrationGib : "0",
	);
	const overlap = rate("overlap", terms.overlap, moving ? "1" : "0");
	const once = add(transfer, overlap);
	if (credit && credit.asset !== terms.currency)
		missing.push("credit-currency");
	if (credit && (credit.starts ?? 0) >= credit.expires)
		missing.push("credit-window");
	if (missing.length) return { status: "unpriced", missing } as const;
	const grant = amount(credit?.amount ?? "0");
	const valid = credit ? active(credit, input.startDay) : false;
	const days = decimalFromBigInt;
	const unit = { coefficient: 1n, scale: input.minorDigits };
	function round(value: Decimal) {
		const result = roundDecimalToMultiple(value, unit, "half-up");
		if (!result) throw new RangeError("Invalid minor unit");
		return result;
	}
	function projection(length: number) {
		const fundedDays = credit
			? Math.max(
					0,
					Math.min(input.startDay + length, credit.expires) -
						Math.max(input.startDay, credit.starts ?? 0),
				)
			: 0;
		const credited = minDecimal(grant, mul(daily, days(BigInt(fundedDays))));
		const recurring = subtract(mul(daily, days(BigInt(length))), credited);
		return {
			total: round(add(once, recurring)),
			credited,
			doubleTransfer: round(add(add(once, transfer), recurring)),
		};
	}
	const now = projection(1),
		month = projection(30),
		quarter = projection(90);
	return {
		status: "estimated",
		projection,
		totals: {
			dailyAfterCreditExpiry: fmt(round(daily)),
			today: fmt(now.total),
			day30: fmt(month.total),
			day90: fmt(quarter.total),
			day90DoubleTransfer: fmt(quarter.doubleTransfer),
			transfer: fmt(transfer),
			overlap: fmt(overlap),
			daily: {
				hosting: fmt(lines.hosting),
				disk: fmt(lines.disk),
				backups: fmt(lines.backups),
				network: fmt(lines.network),
				builds: fmt(lines.builds),
			},
			credit: credit
				? {
						available: valid ? fmt(grant) : "0",
						expires: credit.expires,
						applied30: fmt(month.credited),
						applied90: fmt(quarter.credited),
					}
				: null,
		},
	} as const;
}

function assess(input: PlacementComparison, terms: PlacementTerms) {
	const reasons = disqualifications(input, terms);
	const context = {
		id: terms.id,
		choice: terms.choice,
		payer: terms.payer,
		source: terms.source,
		quotedDay: terms.quotedDay,
		account: terms.account,
	};
	if (reasons.length)
		return { ...context, status: "excluded", reasons } as const;
	return { ...context, ...price(input, terms) };
}
type Estimate = Extract<ReturnType<typeof assess>, { status: "estimated" }>;

function breakEven(baseline: Estimate, candidate: Estimate) {
	let day: number | null = null;
	for (let i = 1; i <= 90; i++) {
		if (
			compare(candidate.projection(i).total, baseline.projection(i).total) > 0
		)
			day = null;
		else day ??= i;
	}
	return day;
}

function recommend(
	maximum: string,
	options: readonly ReturnType<typeof assess>[],
) {
	const serving = options.filter((option) => option.choice !== "pause");
	const cap = amount(maximum);
	const priced = serving.filter(
		(option): option is Estimate => option.status === "estimated",
	);
	const overCap = (option: Estimate) =>
		compare(amount(option.totals.day30), cap) > 0;
	const unaffordable = priced.filter(overCap);
	const eligible = priced
		.filter((option) => !overCap(option))
		.sort((a, b) => compare(amount(a.totals.day30), amount(b.totals.day30)));
	const selected = eligible[0];
	const unpriced = serving.some((option) => option.status === "unpriced");
	return {
		maxFirstMonthCost: maximum,
		selectedId: unpriced ? null : (selected?.id ?? null),
		reason: unpriced
			? "unpriced-hosting"
			: selected
				? "lowest-estimated-first-month"
				: unaffordable.length
					? "over-budget"
					: "no-compatible-hosting",
		overBudgetIds: unaffordable.map((option) => option.id),
	} as const;
}

function modelCost(input: PlacementComparison) {
	const model = input.model;
	if (!model) return;
	if (model.kind !== "metered") return { kind: model.kind };
	const {
		source,
		currency,
		quotedDay,
		validUntilDay,
		tokensPerDay,
		pricePerToken,
	} = model;
	if (
		source === undefined ||
		currency === undefined ||
		quotedDay === undefined ||
		validUntilDay === undefined ||
		pricePerToken === undefined
	) {
		return { kind: model.kind, reason: "missing-model-quote" } as const;
	}
	if (currency !== input.currency) {
		return { kind: model.kind, reason: "model-currency" } as const;
	}
	if (quotedDay > input.startDay || validUntilDay <= input.startDay) {
		return {
			kind: model.kind,
			reason: "model-quote-outside-validity",
		} as const;
	}
	const quote = {
		kind: model.kind,
		source,
		currency,
		quotedDay,
		validUntilDay,
	};
	if (tokensPerDay === undefined) {
		return { ...quote, reason: "missing-model-usage" } as const;
	}
	const daily = mul(amount(tokensPerDay), amount(pricePerToken));
	return { ...quote, tokensPerDay, pricePerToken, dailyEstimate: fmt(daily) };
}

export function comparePlacementCosts(request: PlacementComparison) {
	const input = parsePlacementComparison(request);
	if (new Set(input.terms.map((t) => t.id)).size !== input.terms.length)
		throw new RangeError("Duplicate price terms");
	if (input.terms.filter((t) => t.choice === "stay").length !== 1)
		throw new RangeError("Require exactly one incumbent");
	const results = input.terms
		.map((t) => assess(input, t))
		.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	const incumbent = results.find((r) => r.choice === "stay");
	const complete =
		incumbent?.status === "estimated" &&
		!results.some((r) => r.status === "unpriced" && r.choice !== "pause");
	const ranked = complete
		? results
				.filter(
					(r): r is Estimate =>
						r.status === "estimated" && r.choice !== "pause",
				)
				.sort((a, b) => compare(amount(a.totals.day90), amount(b.totals.day90)))
		: [];
	const low = ranked[0]?.totals.day90;
	const model = modelCost(input);
	const recommendation =
		input.maxFirstMonthCost === undefined
			? undefined
			: recommend(input.maxFirstMonthCost, results);
	return {
		workload: input.workload,
		currency: input.currency,
		startDay: input.startDay,
		region: input.region,
		...(model && { model }),
		...(recommendation && { recommendation }),
		lowestEstimated90DayIds: ranked
			.filter((r) => r.totals.day90 === low)
			.map((r) => r.id),
		options: results.map((r) => {
			if (r.status !== "estimated") return r;
			const { projection, ...view } = r;
			return {
				...view,
				serving: r.choice !== "pause",
				breakEvenByDay90:
					incumbent?.status === "estimated" && r.choice === "move"
						? breakEven(incumbent, r)
						: null,
			};
		}),
	};
}
