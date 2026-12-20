import { isJsonObject, isJsonString } from "./json.js";

export type BudgetScopeIdentity = Readonly<{
	tenantId: string;
	budgetId: string;
	periodId: string;
	policyRevision: string;
}>;

export class BudgetPolicyError extends Error {
	readonly code = "budget.policy.invalid";
}

const IDENTIFIER = /^[^\p{Cc}\p{Cs}]{1,200}$/u;

function invalid(message: string): never {
	throw new BudgetPolicyError(message);
}

export function budgetScopeIdentityKey(identity: BudgetScopeIdentity): string {
	if (!isJsonObject(identity))
		invalid("complete budget scope identity required");
	const values = [
		identity.tenantId,
		identity.budgetId,
		identity.periodId,
		identity.policyRevision,
	];
	if (values.some((value) => !isJsonString(value) || !IDENTIFIER.test(value)))
		invalid("complete budget scope identity required");
	return JSON.stringify(values);
}

export function budgetThresholdUsd(
	budgetUsd: number,
	fraction: number,
): number {
	if (
		!Number.isFinite(budgetUsd) ||
		budgetUsd < 0 ||
		!Number.isFinite(fraction) ||
		fraction <= 0 ||
		fraction > 1
	)
		invalid("invalid budget signal threshold amount");
	return budgetUsd === 0
		? 0
		: Math.max(1e-9, Number((budgetUsd * fraction).toFixed(9)));
}

export function budgetThresholdSignalKey(
	identity: BudgetScopeIdentity,
	fraction: number,
	transition: "crossed" | "recovered" | "reset",
	cycle: number,
): string {
	if (
		!Number.isFinite(fraction) ||
		fraction <= 0 ||
		fraction > 1 ||
		!Number.isInteger(cycle) ||
		(transition === "reset" ? cycle !== 0 : cycle < 1) ||
		cycle > 4294967295 ||
		!["crossed", "recovered", "reset"].includes(transition)
	)
		invalid("invalid scoped budget threshold signal");
	return `budget:v2:${encodeURIComponent(budgetScopeIdentityKey(identity))}:${fraction}:${transition}:${cycle}`;
}
