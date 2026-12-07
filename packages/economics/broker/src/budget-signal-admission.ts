import {
	type BudgetScopeIdentity,
	budgetScopeIdentityKey,
	budgetThresholdSignalKey,
} from "@hobo/core";
import {
	isJsonBoolean,
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonValue,
} from "@hobo/core/json";
import { BUDGET_EVENTS, budgetSignalThresholdUsd } from "./budget-signals.js";

function sameIdentity(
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

export function scopedBudgetSignalUpdate(
	signal: JsonValue | undefined,
	identity: BudgetScopeIdentity,
) {
	if (!isJsonObject(signal) || !isJsonObject(signal.data))
		throw new Error("invalid budget signal");
	const data = signal.data;
	if (
		!sameIdentity(data.identity, identity) ||
		data.tenantId !== identity.tenantId
	)
		throw new Error("invalid or foreign budget signal identity");
	if (
		!isJsonNumber(data.thresholdFraction) ||
		!Number.isFinite(data.thresholdFraction) ||
		data.thresholdFraction <= 0 ||
		data.thresholdFraction > 1
	)
		throw new Error("invalid budget signal threshold");
	if (
		!isJsonNumber(data.budgetUsd) ||
		!Number.isFinite(data.budgetUsd) ||
		data.budgetUsd < 0
	)
		throw new Error("invalid budget signal limit");
	if (
		!isJsonNumber(data.thresholdUsd) ||
		!Number.isFinite(data.thresholdUsd) ||
		data.thresholdUsd !==
			budgetSignalThresholdUsd(data.budgetUsd, data.thresholdFraction)
	)
		throw new Error("invalid budget signal threshold amount");
	if (!isJsonNumber(data.netSpentUsd) || !Number.isFinite(data.netSpentUsd))
		throw new Error("invalid budget signal spend");
	if (
		!isJsonNumber(data.cycle) ||
		!Number.isSafeInteger(data.cycle) ||
		data.cycle < 0 ||
		data.cycle >= 0xffff_ffff
	)
		throw new Error("invalid budget signal cycle");
	if (
		!isJsonString(data.signalKey) ||
		!isJsonString(data.policyDigest) ||
		!isJsonBoolean(data.crossed)
	)
		throw new Error("invalid budget signal evidence");
	const transition =
		signal.type === BUDGET_EVENTS.StateReset
			? "reset"
			: signal.type === BUDGET_EVENTS.ThresholdCrossed
				? "crossed"
				: signal.type === BUDGET_EVENTS.Recovered
					? "recovered"
					: undefined;
	if (!transition) throw new Error("unsupported CI budget signal transition");
	if (
		data.signalKey !==
			budgetThresholdSignalKey(
				identity,
				data.thresholdFraction,
				transition,
				data.cycle,
			) ||
		!/^[a-f0-9]{64}$/.test(data.policyDigest)
	)
		throw new Error("budget signal identity, revision or reset mismatch");
	const initiallyCrossed = data.budgetUsd === 0;
	const crossed = data.cycle % 2 === 0 ? initiallyCrossed : !initiallyCrossed;
	if (
		data.crossed !== crossed ||
		(transition === "reset"
			? data.netSpentUsd !== 0
			: (transition === "crossed") !== crossed ||
				data.netSpentUsd >= data.thresholdUsd !== crossed)
	)
		throw new Error("budget signal state disagrees with threshold");
	return {
		key: `broker:v2:${budgetScopeIdentityKey(identity)}:${data.thresholdFraction}`,
		watermark: data.cycle + 1,
		crossed,
	};
}
