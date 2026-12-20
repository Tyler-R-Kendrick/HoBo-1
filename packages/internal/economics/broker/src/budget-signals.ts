import { createHash } from "node:crypto";
import {
	type BudgetScopeIdentity,
	budgetScopeIdentityKey,
	budgetThresholdSignalKey,
} from "@hobo/core/budget-scope";
import {
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
} from "@hobo/core/json";
import {
	addDecimal,
	compareDecimal,
	DECIMAL_ZERO,
	type Decimal,
	formatDecimal,
	multiplyDecimal,
	subtractDecimal,
} from "@hobo/economics-pricing/decimal";
import { decimalFromNumber } from "./billing-decimal.js";
import { METER_USAGE_RECORDED_EVENT } from "./metering.js";

export const BUDGET_EVENTS = Object.freeze({
	ThresholdCrossed: "budget.ThresholdCrossed",
	Recovered: "budget.Recovered",
	CreditApplied: "budget.CreditApplied",
	StateReset: "budget.StateReset",
} as const);

export interface BudgetSignalPolicy {
	budgetUsd: number;
	thresholds?: readonly number[];
	identity: BudgetScopeIdentity;
}

export interface BudgetSignalState {
	tenantId: string;
	budgetUsd: number;
	spentUsd: number;
	creditUsd: number;
	netSpentUsd: number;
	sampleCount: number;
	crossed: Record<string, boolean>;
}

export interface BudgetSignalData {
	tenantId: string;
	thresholdFraction: number;
	thresholdUsd: number;
	budgetUsd: number;
	netSpentUsd: number;
	cycle: number;
	signalKey: string;
	identity: BudgetScopeIdentity;
	policyDigest: string;
	crossed: boolean;
}

export interface BudgetSignal {
	type:
		| typeof BUDGET_EVENTS.ThresholdCrossed
		| typeof BUDGET_EVENTS.Recovered
		| typeof BUDGET_EVENTS.StateReset;
	data: BudgetSignalData;
}

interface FactLike {
	type: string;
	data?: unknown;
	meta?: unknown;
}

export interface BudgetSignalFold {
	state: BudgetSignalState;
	signals: BudgetSignal[];
}

export function sameIdentity(
	value: JsonValue | undefined,
	identity: BudgetScopeIdentity,
): boolean {
	return (
		isJsonObject(value) &&
		value.tenantId === identity.tenantId &&
		value.budgetId === identity.budgetId &&
		value.periodId === identity.periodId &&
		value.policyRevision === identity.policyRevision
	);
}

function matchesSignal(data: JsonObject, expected: BudgetSignalData): boolean {
	return (
		data.tenantId === expected.tenantId &&
		data.thresholdFraction === expected.thresholdFraction &&
		data.thresholdUsd === expected.thresholdUsd &&
		data.budgetUsd === expected.budgetUsd &&
		data.netSpentUsd === expected.netSpentUsd &&
		data.cycle === expected.cycle &&
		data.signalKey === expected.signalKey &&
		data.policyDigest === expected.policyDigest &&
		data.crossed === expected.crossed &&
		sameIdentity(data.identity, expected.identity)
	);
}

function projectSignalAmount(
	amount: Decimal,
	description = "budget signal amount",
): number {
	const projected = Number(formatDecimal(amount));
	if (
		!Number.isFinite(projected) ||
		(amount.coefficient !== 0n && projected === 0)
	)
		throw new RangeError(
			`${description} cannot be represented on the numeric wire`,
		);
	return projected;
}

function thresholdAmount(budgetUsd: number, fraction: number): Decimal {
	const budget = decimalFromNumber(budgetUsd);
	const threshold = decimalFromNumber(fraction);
	if (!budget || !threshold || fraction <= 0 || fraction > 1)
		throw new TypeError("budget and threshold must be finite and nonnegative");
	return multiplyDecimal(budget, threshold);
}

export function budgetSignalThresholdUsd(
	budgetUsd: number,
	fraction: number,
): number {
	return projectSignalAmount(thresholdAmount(budgetUsd, fraction));
}

export function foldBudgetSignals(
	events: Iterable<FactLike>,
	policy: BudgetSignalPolicy,
): BudgetSignalFold {
	const budgetUsd = policy.budgetUsd;
	if (!Number.isFinite(budgetUsd) || budgetUsd < 0) {
		throw new TypeError("policy.budgetUsd must be a nonnegative number");
	}
	const thresholds = [...(policy.thresholds ?? [1])].sort((a, b) => a - b);
	if (
		thresholds.length === 0 ||
		new Set(thresholds).size !== thresholds.length ||
		thresholds.some((t) => !Number.isFinite(t) || t <= 0 || t > 1)
	) {
		throw new TypeError("policy.thresholds must be fractions in (0, 1]");
	}
	const thresholdAmounts = new Map(
		thresholds.map((fraction) => {
			const exact = thresholdAmount(budgetUsd, fraction);
			return [
				String(fraction),
				{ exact, projected: projectSignalAmount(exact) },
			] as const;
		}),
	);
	const { tenantId, budgetId, periodId, policyRevision } = policy.identity;
	const identity = { tenantId, budgetId, periodId, policyRevision };
	budgetScopeIdentityKey(identity);
	const policyDigest = createHash("sha256")
		.update(JSON.stringify({ budgetUsd, thresholds }))
		.digest("hex");
	const signalKey = (
		threshold: number,
		transition: "crossed" | "recovered" | "reset",
		cycle: number,
	) => budgetThresholdSignalKey(identity, threshold, transition, cycle);

	const state: BudgetSignalState = {
		tenantId,
		budgetUsd,
		spentUsd: 0,
		creditUsd: 0,
		netSpentUsd: 0,
		sampleCount: 0,
		crossed: Object.fromEntries(
			thresholds.map((t) => [String(t), budgetUsd === 0]),
		),
	};
	const cycles: Record<string, number> = Object.fromEntries(
		thresholds.map((t) => [String(t), 0]),
	);
	const signals: BudgetSignal[] = [];

	const buffered = Array.isArray(events) ? events : [...events];
	type RecordedEntry = { type: string; data: unknown; metadataKey: unknown };
	const recorded = new Map<string, RecordedEntry[]>();
	const unmatched = new Set<RecordedEntry>();
	for (const event of buffered) {
		const isSignal =
			event.type === BUDGET_EVENTS.ThresholdCrossed ||
			event.type === BUDGET_EVENTS.Recovered ||
			event.type === BUDGET_EVENTS.StateReset;
		const data = event.data;
		const metadataKey = isJsonObject(event.meta)
			? event.meta.idempotencyKey
			: undefined;
		const entry: RecordedEntry = { type: event.type, data, metadataKey };
		if (isSignal && isJsonObject(data)) {
			const belongsToPolicy = sameIdentity(data.identity, identity);
			if (belongsToPolicy) {
				unmatched.add(entry);
				if (data.tenantId !== tenantId)
					throw new TypeError(
						"budget signal scope conflicts with its identity; reconcile the journal",
					);
				if (data.policyDigest !== policyDigest)
					throw new TypeError(
						"budget cap or thresholds changed without a policy revision",
					);
				if (!isJsonString(data.signalKey) || !data.signalKey)
					throw new TypeError(
						"budget signal identity is missing; reconcile the journal",
					);
			}
		}
		const keys = new Set<string>();
		if (
			isSignal &&
			isJsonObject(data) &&
			isJsonString(data.signalKey) &&
			data.signalKey
		)
			keys.add(data.signalKey);
		if (isJsonString(metadataKey) && metadataKey) keys.add(metadataKey);
		for (const key of keys) {
			const entries = recorded.get(key) ?? [];
			entries.push(entry);
			recorded.set(key, entries);
		}
	}
	const emitted = new Set<string>();
	function emitOrCheck(signal: BudgetSignal): void {
		const key = signal.data.signalKey;
		const entries = recorded.get(key) ?? [];
		if (
			entries.some(
				(entry) =>
					entry.type !== signal.type ||
					!isJsonObject(entry.data) ||
					!matchesSignal(entry.data, signal.data) ||
					(entry.metadataKey !== undefined && entry.metadataKey !== key),
			)
		)
			throw new TypeError(
				"budget signal conflicts with reconstructed transition; reconcile the journal",
			);
		for (const entry of entries) unmatched.delete(entry);
		if (entries.length || emitted.has(key)) return;
		emitted.add(key);
		signals.push(signal);
	}
	for (const threshold of thresholds) {
		const key = signalKey(threshold, "reset", 0);
		emitOrCheck({
			type: BUDGET_EVENTS.StateReset,
			data: {
				tenantId,
				identity,
				policyDigest,
				thresholdFraction: threshold,
				thresholdUsd: budgetSignalThresholdUsd(budgetUsd, threshold),
				budgetUsd,
				netSpentUsd: 0,
				cycle: 0,
				crossed: budgetUsd === 0,
				signalKey: key,
			},
		});
	}

	let exactSpent = DECIMAL_ZERO;
	let exactCredit = DECIMAL_ZERO;
	for (const event of buffered) {
		if (
			event.type === BUDGET_EVENTS.ThresholdCrossed ||
			event.type === BUDGET_EVENTS.Recovered ||
			event.type === BUDGET_EVENTS.StateReset
		) {
			continue;
		}
		if (
			event.type !== METER_USAGE_RECORDED_EVENT &&
			event.type !== BUDGET_EVENTS.CreditApplied
		)
			continue;
		const data = event.data;
		if (!isJsonObject(data))
			throw new TypeError("financial fact scope and amount are required");
		if (!isJsonString(data.tenantId) || !data.tenantId)
			throw new TypeError("financial fact tenant scope is required");
		if (data.tenantId !== tenantId) continue;
		if (
			!isJsonString(data.budgetId) ||
			!data.budgetId ||
			!isJsonString(data.periodId) ||
			!data.periodId
		)
			throw new TypeError(
				"financial fact budget and period scope are required",
			);
		if (
			data.budgetId !== identity.budgetId ||
			data.periodId !== identity.periodId
		)
			continue;

		if (event.type === METER_USAGE_RECORDED_EVENT) {
			const cost = data.costUsd;
			if (!isJsonNumber(cost) || !Number.isFinite(cost) || cost < 0) {
				throw new TypeError("usage charge must be finite and nonnegative");
			}
			const amount = decimalFromNumber(cost);
			if (!amount)
				throw new TypeError("usage charge must be finite and nonnegative");
			exactSpent = addDecimal(exactSpent, amount);
			state.spentUsd = projectSignalAmount(exactSpent, "usage spend");
			state.sampleCount += 1;
		} else if (event.type === BUDGET_EVENTS.CreditApplied) {
			const amount = data.amountUsd;
			if (!isJsonNumber(amount) || !Number.isFinite(amount) || amount < 0) {
				throw new TypeError("credit amount must be finite and nonnegative");
			}
			const value = decimalFromNumber(amount);
			if (!value)
				throw new TypeError("credit amount must be finite and nonnegative");
			exactCredit = addDecimal(exactCredit, value);
			state.creditUsd = projectSignalAmount(exactCredit, "credit total");
		}

		const exactNet = subtractDecimal(exactSpent, exactCredit);
		state.netSpentUsd = projectSignalAmount(exactNet);
		for (const threshold of thresholds) {
			const key = String(threshold);
			const amount = thresholdAmounts.get(key);
			if (!amount) throw new Error("budget threshold is missing");
			const crossedNow = compareDecimal(exactNet, amount.exact) >= 0;
			if (state.netSpentUsd >= amount.projected !== crossedNow)
				throw new RangeError(
					"budget threshold decision cannot be represented on the numeric wire",
				);
			if (crossedNow === state.crossed[key]) continue;
			state.crossed[key] = crossedNow;
			const cycle = (cycles[key] ?? 0) + 1;
			cycles[key] = cycle;
			const signal: BudgetSignal = {
				type: crossedNow
					? BUDGET_EVENTS.ThresholdCrossed
					: BUDGET_EVENTS.Recovered,
				data: {
					tenantId,
					thresholdFraction: threshold,
					thresholdUsd: budgetSignalThresholdUsd(budgetUsd, threshold),
					budgetUsd,
					netSpentUsd: state.netSpentUsd,
					cycle,
					identity,
					policyDigest,
					crossed: crossedNow,
					signalKey: signalKey(
						threshold,
						crossedNow ? "crossed" : "recovered",
						cycle,
					),
				},
			};
			emitOrCheck(signal);
		}
	}

	if (unmatched.size)
		throw new TypeError(
			"recorded budget signal has no reconstructed transition; reconcile the journal",
		);
	return { state, signals };
}

export function budgetSignalEventInputs(signals: readonly BudgetSignal[]): {
	type: string;
	data: BudgetSignalData;
	meta: { idempotencyKey: string };
}[] {
	return signals.map((signal) => ({
		type: signal.type,
		data: signal.data,
		meta: { idempotencyKey: signal.data.signalKey },
	}));
}
