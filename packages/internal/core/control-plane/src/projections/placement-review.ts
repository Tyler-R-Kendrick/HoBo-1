import type {
	ActualCost,
	CostReconciliationInput,
	CostReconciliationReport,
	EstimatedCost,
} from "./cost-reconciliation.js";

type CostCategory =
	| "hosting"
	| "storage"
	| "backup"
	| "network"
	| "build"
	| "overage"
	| "discount"
	| "transfer"
	| "shared"
	| "refund";
type Scope = Pick<CostReconciliationInput, "deploymentId" | "currency"> & {
	readonly provider: string;
	readonly periodStartMs: number;
	readonly periodEndMs: number;
};
type Allocation = Pick<Scope, "provider"> & {
	readonly offerId: string;
	readonly category: CostCategory;
};
type Meter = Scope &
	Pick<Allocation, "offerId"> &
	Pick<ActualCost, "resource"> & {
		readonly usageId: string;
		readonly measuredAtMs: number;
		readonly quantity: string;
		readonly unit: string;
	};
type Charge = Scope &
	ActualCost &
	Allocation & {
		readonly lineId: string;
		readonly usageId: string;
		readonly postedAtMs: number;
		readonly effectiveAtMs: number;
		readonly creditStartsAtMs?: number;
		readonly creditExpiresAtMs?: number;
	};
type Statement = Scope &
	Pick<ActualCost, "minorUnits"> & {
		readonly closedAtMs: number;
		readonly lineCount: number;
	};

export type PlacementPeriod = Omit<Scope, "provider"> & {
	readonly serviceLevel: string;
	readonly expected: readonly (EstimatedCost & Allocation)[];
	readonly meters: readonly Meter[];
	readonly charges: readonly Charge[];
	readonly statements: readonly Statement[];
};

export type PlacementReview = {
	readonly period: PlacementPeriod;
	readonly baseline?: PlacementPeriod;
	readonly asOfMs: number;
	readonly notifyAboveMinorUnits?: number;
};

function integer(n: number) {
	if (!Number.isSafeInteger(n))
		throw new RangeError("Expected exact integer cost or timestamp");
	return n;
}
function key(...parts: string[]) {
	if (parts.some((value) => !value.trim()))
		throw new Error("Missing billing identity");
	return JSON.stringify(parts);
}
function ledgerId(a: Allocation & Pick<ActualCost, "resource">) {
	return key(a.provider, a.offerId, a.resource, a.category);
}
function invalidSign(item: Allocation & Pick<EstimatedCost, "minorUnits">) {
	return item.category === "refund" || item.category === "discount"
		? item.minorUnits > 0
		: item.minorUnits < 0;
}
function compareText(a: string, b: string) {
	return a < b ? -1 : a > b ? 1 : 0;
}
function scopeOf(event: Scope) {
	return JSON.stringify([
		event.deploymentId,
		event.provider,
		event.currency,
		event.periodStartMs,
		event.periodEndMs,
	]);
}
function readPeriod(period: PlacementPeriod, asOf: number) {
	const {
		periodStartMs: start,
		periodEndMs: end,
		expected,
		meters,
		charges,
		statements,
		serviceLevel,
	} = period;
	key(serviceLevel, period.deploymentId, period.currency);
	if (integer(start) < 0 || integer(end) <= start || expected.length === 0)
		throw new Error("Require a positive period and a recorded offer");
	const liabilities = new Map<string, Allocation & EstimatedCost>();
	const providers = new Set<string>();
	const resources = new Set<string>();
	let budget = 0n;
	for (const item of expected) {
		const id = ledgerId(item);
		if (invalidSign(item)) throw new Error("Wrong offer sign");
		if (liabilities.has(id)) throw new Error("Duplicate offer line");
		liabilities.set(id, item);
		resources.add(key(item.provider, item.offerId, item.resource));
		providers.add(item.provider);
		budget += BigInt(Math.abs(integer(item.minorUnits)));
	}
	const belongs = (row: Scope) =>
		providers.has(row.provider) &&
		scopeOf(row) === scopeOf({ ...period, provider: row.provider });
	const included = (at: number) =>
		integer(at) >= start && at < end && at <= asOf;
	const usage = new Map<string, Meter>();
	const load = new Set<string>();
	const missing = new Set<string>();
	if (asOf < end) missing.add("period-open");
	for (const item of meters) {
		if (integer(item.measuredAtMs) > asOf) continue;
		if (
			!belongs(item) ||
			!included(item.measuredAtMs) ||
			!resources.has(key(item.provider, item.offerId, item.resource))
		)
			throw new Error("Usage outside reviewed placement");
		const id = key(item.provider, item.usageId);
		const readingIdentity = key(
			item.offerId,
			item.resource,
			item.quantity,
			item.unit,
			String(item.measuredAtMs),
		);
		const prior = usage.get(id);
		if (
			prior !== undefined &&
			key(
				prior.offerId,
				prior.resource,
				prior.quantity,
				prior.unit,
				String(prior.measuredAtMs),
			) !== readingIdentity
		)
			throw new Error("Conflicting usage identity");
		if (!/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/u.test(item.quantity))
			throw new Error("Invalid usage measurement");
		usage.set(id, item);
		load.add(key(item.provider, item.offerId, item.resource));
	}
	for (const id of resources)
		if (!load.has(id)) missing.add(`missing-meter:${id}`);
	const invoices = new Map<string, Statement>();
	for (const invoice of statements) {
		if (integer(invoice.closedAtMs) > asOf) continue;
		if (
			!belongs(invoice) ||
			integer(invoice.closedAtMs) < end ||
			integer(invoice.lineCount) < 0 ||
			invoices.has(invoice.provider)
		)
			throw new Error("Invalid closing statement");
		integer(invoice.minorUnits);
		invoices.set(invoice.provider, invoice);
	}
	const unique = new Map<string, Charge>();
	for (const charge of charges) {
		if (integer(charge.postedAtMs) > asOf) continue;
		const id = key(charge.provider, charge.lineId);
		const prior = unique.get(id);
		if (prior) {
			if (
				scopeOf(prior) !== scopeOf(charge) ||
				ledgerId(prior) !== ledgerId(charge) ||
				prior.usageId !== charge.usageId ||
				prior.effectiveAtMs !== charge.effectiveAtMs ||
				prior.minorUnits !== charge.minorUnits ||
				prior.creditStartsAtMs !== charge.creditStartsAtMs ||
				prior.creditExpiresAtMs !== charge.creditExpiresAtMs ||
				prior.postedAtMs !== charge.postedAtMs
			)
				throw new Error("Conflicting invoice line");
			continue;
		}
		budget += BigInt(Math.abs(integer(charge.minorUnits)));
		unique.set(id, charge);
	}
	if (budget > BigInt(Number.MAX_SAFE_INTEGER))
		throw new RangeError("Bill exceeds exact minor unit range");
	const unallocated: (Pick<Charge, "currency" | "minorUnits"> & {
		id: string;
		reason: string;
	})[] = [];
	const allocated: ActualCost[] = [];
	const attribution: (Allocation &
		Pick<Charge, "lineId" | "usageId" | "resource" | "minorUnits">)[] = [];
	const observed = new Map<string, { minorUnits: number; count: number }>();
	const metered = new Set<string>();
	for (const [id, charge] of [...unique].sort(([a], [b]) =>
		compareText(a, b),
	)) {
		const meterKey = charge.usageId?.trim()
			? key(charge.provider, charge.usageId)
			: "";
		const details = usage.get(meterKey);
		const match = belongs(charge) && included(charge.effectiveAtMs);
		if (match) {
			const sum = observed.get(charge.provider) ?? { minorUnits: 0, count: 0 };
			sum.minorUnits += charge.minorUnits;
			sum.count++;
			observed.set(charge.provider, sum);
		}
		const closing = invoices.get(charge.provider);
		if (match && closing && charge.postedAtMs > closing.closedAtMs)
			missing.add(`outdated-invoice:${charge.provider}`);
		let issue: string | undefined;
		if (!match) issue = "out-of-scope";
		else if (
			charge.category === "discount" &&
			(charge.creditStartsAtMs === undefined ||
				charge.creditExpiresAtMs === undefined ||
				integer(charge.creditStartsAtMs) > charge.effectiveAtMs ||
				integer(charge.creditExpiresAtMs) <= charge.effectiveAtMs)
		)
			issue = "credit-outside-grant";
		else if (charge.postedAtMs < charge.effectiveAtMs) issue = "invalid-date";
		else if (!details) issue = "missing-usage";
		else if (
			details.offerId !== charge.offerId ||
			details.resource !== charge.resource
		)
			issue = "wrong-usage";
		else if (invalidSign(charge)) issue = "wrong-sign";
		if (issue) {
			unallocated.push({
				id,
				reason: issue,
				currency: charge.currency,
				minorUnits: charge.minorUnits,
			});
			continue;
		}
		metered.add(meterKey);
		const {
			provider,
			offerId,
			resource,
			category,
			lineId,
			usageId,
			minorUnits,
		} = charge;
		attribution.push({
			provider,
			offerId,
			resource,
			category,
			lineId,
			usageId,
			minorUnits,
		});
		allocated.push({
			resource: ledgerId(charge),
			currency: charge.currency,
			minorUnits: charge.minorUnits,
		});
	}
	const billed = new Set(allocated.map((line) => line.resource));
	for (const id of liabilities.keys())
		if (!billed.has(id)) missing.add(`missing-charge:${id}`);
	for (const provider of providers) {
		const invoice = invoices.get(provider),
			actual = observed.get(provider);
		if (!invoice) missing.add(`missing-invoice:${provider}`);
		else if (
			invoice.lineCount !== (actual?.count ?? 0) ||
			invoice.minorUnits !== (actual?.minorUnits ?? 0)
		)
			missing.add(`invoice-mismatch:${provider}`);
	}
	for (const id of usage.keys())
		if (!metered.has(id)) missing.add(`unattributed-usage:${id}`);
	const workload = JSON.stringify(
		[...usage.values()].map((m) => key(m.resource, m.unit, m.quantity)).sort(),
	);
	return {
		workload,
		estimated: [...liabilities].map(([resource, item]) => ({
			resource,
			minorUnits: item.minorUnits,
		})),
		actual: allocated,
		attribution,
		missing: [...missing].sort(),
		unallocated,
		complete: !missing.size && !unallocated.length,
	};
}
export function reviewPlacementCosts(
	input: PlacementReview,
	reconcile: (input: CostReconciliationInput) => CostReconciliationReport,
) {
	const { period, baseline, asOfMs, notifyAboveMinorUnits: threshold } = input;
	if (
		integer(asOfMs) < 0 ||
		(threshold !== undefined && integer(threshold) < 0)
	)
		throw new RangeError("Invalid review settings");
	const audit = readPeriod(period, asOfMs);
	const duration = period.periodEndMs - period.periodStartMs;
	const report = reconcile({
		deploymentId: period.deploymentId,
		currency: period.currency,
		estimatePeriodMs: duration,
		observedWindowMs: audit.complete ? duration : 0,
		estimated: audit.estimated,
		actual: audit.actual,
	});
	const { estimatedMinorUnits, actualMinorUnits } = report.totals;
	const varianceMinorUnits = audit.complete
		? (report.totals.varianceMinorUnits ?? null)
		: null;
	const notify =
		varianceMinorUnits !== null &&
		threshold !== undefined &&
		Math.abs(varianceMinorUnits) > threshold;
	const contributors = report.findings
		.map((f) => ({ ...f, delta: f.actualMinorUnits - f.estimatedMinorUnits }))
		.sort(
			(a, b) =>
				Math.abs(b.delta) - Math.abs(a.delta) ||
				compareText(a.resource, b.resource),
		);
	let savingsMinorUnits: number | null = null;
	const previous = baseline && readPeriod(baseline, asOfMs);
	if (
		audit.complete &&
		baseline &&
		previous?.complete &&
		baseline.deploymentId === period.deploymentId &&
		baseline.currency === period.currency &&
		baseline.serviceLevel === period.serviceLevel &&
		baseline.periodEndMs <= period.periodStartMs &&
		baseline.periodEndMs - baseline.periodStartMs === duration &&
		previous.workload === audit.workload
	) {
		const prior = previous.actual.reduce(
			(sum, item) => sum + item.minorUnits,
			0,
		);
		savingsMinorUnits = integer(prior - actualMinorUnits);
	}
	return {
		deploymentId: period.deploymentId,
		currency: period.currency,
		complete: audit.complete,
		missing: audit.missing,
		unallocated: audit.unallocated,
		attribution: audit.attribution,
		baseline:
			previous && baseline
				? {
						currency: baseline.currency,
						complete: previous.complete,
						missing: previous.missing,
						unallocated: previous.unallocated,
						attribution: previous.attribution,
					}
				: null,
		estimatedMinorUnits,
		actualMinorUnits,
		varianceMinorUnits,
		notify,
		contributors,
		savingsMinorUnits,
	};
}
