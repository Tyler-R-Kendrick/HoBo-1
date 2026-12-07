import { createHash } from "node:crypto";
import type { HoboManifest } from "@hobo/bindles";
import { canonicalJson } from "@hobo/contracts";
import type { JsonObject, JsonValue } from "@hobo/core";
import {
	type BudgetPolicy,
	evaluateBudgetPolicy,
	parseBudgetPolicy,
} from "@hobo/core";
import { cloneAsJson, isJsonNumber, isJsonObject } from "@hobo/core/json";
import type {
	HostingResourceCommitment as AllocationWire,
	HostingBudgetSnapshot as BudgetWire,
	HostingPlanCommitment as CommitmentWire,
	HostingChargeComponent as ComponentWire,
	HostingEntitlementClaim as EntitlementClaimWire,
	HostingEntitlement as EntitlementWire,
	HostingPlanningInput as PlanningWire,
	HostingProviderCharge as ProviderChargeWire,
	HostingPriceQuote as QuoteWire,
	HostingUsageBound as UsageWire,
} from "../_generated/hosting_planning_pb.js";
import type { ResourceDefinition } from "../registry/catalog.js";
import {
	hostingChargeProblem,
	namedFinancialField,
} from "./hosting-charges.js";

export type HostingBudgetSnapshot = Readonly<Omit<BudgetWire, "$typeName">>;
export type HostingChargeComponent = Readonly<Omit<ComponentWire, "$typeName">>;
export type HostingProviderCharge = Readonly<
	Omit<ProviderChargeWire, "$typeName">
>;
export type HostingEntitlementClaim = Readonly<
	Omit<EntitlementClaimWire, "$typeName">
>;
export type HostingPriceQuote = Readonly<
	Omit<QuoteWire, "$typeName" | "components"> & {
		components?: readonly HostingChargeComponent[];
	}
>;
export type HostingUsageBound = Readonly<Omit<UsageWire, "$typeName">>;
export type HostingEntitlement = Readonly<
	Omit<EntitlementWire, "$typeName" | "definitionIds" | "costClasses"> & {
		definitionIds: readonly string[];
		costClasses?: readonly string[];
	}
>;
export type HostingResourceCommitment = Readonly<
	Omit<
		AllocationWire,
		"$typeName" | "providerCharges" | "entitlementClaims"
	> & {
		providerCharges: readonly HostingProviderCharge[];
		entitlementClaims: readonly HostingEntitlementClaim[];
	}
>;
export type HostingPlanCommitment = Readonly<
	Omit<CommitmentWire, "$typeName" | "allocations" | "evidence"> & {
		allocations: readonly HostingResourceCommitment[];
		evidence: HostingPlanningInput;
	}
>;
export type HostingPlanningInput = Readonly<
	Omit<
		PlanningWire,
		| "$typeName"
		| "budget"
		| "quotes"
		| "usages"
		| "entitlements"
		| "providerBudgets"
		| "budgetPolicy"
	> & {
		budget: HostingBudgetSnapshot;
		quotes: readonly HostingPriceQuote[];
		usages: readonly HostingUsageBound[];
		entitlements: readonly HostingEntitlement[];
		providerBudgets: readonly HostingBudgetSnapshot[];
		budgetPolicy?: JsonObject;
	}
>;

type Fraction = readonly [bigint, bigint];
const ZERO: Fraction = [0n, 1n];
const PERIOD_MS = new Map([
	["second", 1000],
	["minute", 60_000],
	["hour", 3_600_000],
	["day", 86_400_000],
]);

export class HostingPlanningError extends Error {
	readonly code = "budget.invalid-evidence";
}

interface ManifestHostingPolicy {
	required: boolean;
	hardLimitMicros: number | undefined;
	spendCapMicros: number | undefined;
	budgetPolicy: BudgetPolicy | undefined;
}

export function manifestHostingPolicy(
	manifest: HoboManifest,
): ManifestHostingPolicy {
	let required = false;
	let hardLimitMicros: number | undefined;
	let spendCapMicros: number | undefined;
	let budgetPolicy: BudgetPolicy | undefined;
	function usd(value: JsonValue, name: string): number {
		requireEvidence(
			isJsonNumber(value) && value >= 0,
			`${name} must be a nonnegative USD number`,
		);
		const amount = fraction(value),
			micros = amount[0] * 1_000_000n;
		requireEvidence(
			micros % amount[1] === 0n,
			`${name} must use whole USD micro-units`,
		);
		return checkedMicros(micros / amount[1]);
	}
	function inspect(value: JsonValue, scope: "manifest" | "nested"): void {
		if (!isJsonObject(value)) return;
		const policy = value.policy;
		if (isJsonObject(policy)) {
			if (policy.budgetPolicy !== undefined) {
				required = true;
				requireEvidence(
					scope === "manifest",
					"declare the scoped budget at manifest.policy.budgetPolicy",
				);
				const shared = readBudgetPolicy(policy.budgetPolicy);
				budgetPolicy = shared;
				hardLimitMicros = Math.min(
					hardLimitMicros ?? Infinity,
					shared.limitMicros,
				);
			}
			requireEvidence(
				policy.budget === undefined,
				"declare the scoped budget at manifest.policy.budgetPolicy",
			);
			requireEvidence(
				policy.costAvailabilityProfile === undefined ||
					isJsonObject(policy.costAvailabilityProfile),
				"declared cost/availability profile must be an object",
			);
			if (
				policy.costAvailabilityProfile !== undefined ||
				policy.spendCapUsd !== undefined
			)
				required = true;
			if (policy.spendCapUsd !== undefined)
				spendCapMicros = Math.min(
					spendCapMicros ?? Infinity,
					usd(policy.spendCapUsd, "spendCapUsd"),
				);
			if (
				isJsonObject(policy.costAvailabilityProfile) &&
				policy.costAvailabilityProfile.budgetUsd !== undefined
			)
				hardLimitMicros = Math.min(
					hardLimitMicros ?? Infinity,
					usd(
						policy.costAvailabilityProfile.budgetUsd,
						"costAvailabilityProfile.budgetUsd",
					),
				);
		}
		for (const [key, child] of Object.entries(value))
			if (key !== "policy") {
				if (Array.isArray(child)) {
					for (const entry of child) inspect(entry, "nested");
				} else inspect(child, "nested");
			}
	}
	inspect(cloneAsJson(manifest.value), "manifest");
	return { required, hardLimitMicros, spendCapMicros, budgetPolicy };
}

function readBudgetPolicy(value: JsonValue): BudgetPolicy {
	try {
		return parseBudgetPolicy(value);
	} catch (error) {
		throw new HostingPlanningError(
			`invalid shared budget policy: ${String(error)}`,
			{ cause: error },
		);
	}
}

function requireEvidence(
	condition: boolean,
	message: string,
): asserts condition {
	if (!condition) throw new HostingPlanningError(message);
}

function money(value: number, field: string): void {
	requireEvidence(
		Number.isSafeInteger(value) && value >= 0,
		`${field} must be a nonnegative safe integer`,
	);
}

function quantity(value: number, field: string): void {
	requireEvidence(
		Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER,
		`${field} must be a finite nonnegative quantity`,
	);
}

function fraction(value: number): Fraction {
	const [mantissa, exponentText] = String(value).toLowerCase().split("e");
	const [integer, decimals = ""] = mantissa.split(".");
	const exponent = Number(exponentText ?? 0) - decimals.length;
	const numerator = BigInt(integer + decimals);
	return [
		numerator * 10n ** BigInt(Math.max(0, exponent)),
		10n ** BigInt(Math.max(0, -exponent)),
	];
}
function subtract(left: Fraction, right: Fraction): Fraction {
	let divisor = left[1],
		remainder = right[1];
	while (remainder !== 0n)
		[divisor, remainder] = [remainder, divisor % remainder];
	const leftScale = right[1] / divisor,
		rightScale = left[1] / divisor;
	return [left[0] * leftScale - right[0] * rightScale, left[1] * leftScale];
}
function lessThan(left: Fraction, right: Fraction): boolean {
	return left[0] * right[1] < right[0] * left[1];
}
function minimum(left: Fraction, right: Fraction): Fraction {
	return lessThan(right, left) ? right : left;
}
function positive(value: Fraction): Fraction {
	return lessThan(ZERO, value) ? value : ZERO;
}
function ceil(value: Fraction): bigint {
	return (value[0] + value[1] - 1n) / value[1];
}
function checkedMicros(value: bigint): number {
	requireEvidence(
		value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER),
		"quoted cost overflows integer micro-units",
	);
	return Number(value);
}
function multiplyRate(units: Fraction, rate: number): number {
	return checkedMicros(ceil([units[0] * BigInt(rate), units[1]]));
}
function sumMoney(...values: number[]): number {
	return checkedMicros(values.reduce((sum, value) => sum + BigInt(value), 0n));
}

function withoutProtobufMetadata(value: JsonValue): JsonValue {
	if (Array.isArray(value)) return value.map(withoutProtobufMetadata);
	if (!isJsonObject(value)) return value;
	return Object.fromEntries(
		Object.entries(value)
			.filter(([key]) => key !== "$typeName" && key !== "$unknown")
			.map(([key, child]) => [key, withoutProtobufMetadata(child)]),
	);
}

export function canonicalHostingEvidence<T>(value: T): string {
	return canonicalJson(withoutProtobufMetadata(cloneAsJson(value)));
}

function hostingBudgetExposure(budget: HostingBudgetSnapshot): number {
	for (const name of [
		"settledMicros",
		"committedMicros",
		"unresolvedMicros",
		"recoveryReserveMicros",
	]) {
		money(budget[name], `budget.${name}`);
	}
	return sumMoney(
		budget.settledMicros,
		budget.committedMicros,
		budget.unresolvedMicros,
		budget.recoveryReserveMicros,
	);
}

export function hostingBudgetHeadroom(budget: HostingBudgetSnapshot): number {
	money(budget.capMicros, "budget.capMicros");
	return Math.max(0, budget.capMicros - hostingBudgetExposure(budget));
}

function validateBudget(
	budget: HostingBudgetSnapshot,
	input: HostingPlanningInput,
): void {
	for (const name of [
		"budgetId",
		"tenantId",
		"scopeId",
		"periodId",
		"policyRevision",
	])
		requireEvidence(
			namedFinancialField(budget[name]),
			`budget.${name} is required`,
		);
	for (const name of [
		"ledgerSeq",
		"periodStartMs",
		"periodEndMs",
		"observedAtMs",
		"validUntilMs",
	])
		money(budget[name], `budget.${name}`);
	requireEvidence(
		/^[A-Z]{3}$/.test(budget.currency),
		"budget currency must be explicit",
	);
	requireEvidence(
		budget.periodStartMs <= input.nowMs &&
			input.horizonEndMs <= budget.periodEndMs,
		"planning horizon must stay within the funded budget period",
	);
	requireEvidence(
		budget.observedAtMs <= input.nowMs &&
			input.nowMs - budget.observedAtMs <= input.maxObservationAgeMs &&
			budget.validUntilMs > input.nowMs,
		"budget snapshot is stale or future-dated",
	);
	void hostingBudgetHeadroom(budget);
}

export function createHostingPlanningPass(incoming: HostingPlanningInput) {
	const snapshot = structuredClone(incoming);
	const input = {
		...snapshot,
		quotes: snapshot.quotes.map((quote) => ({
			...quote,
			components: (quote.components ?? []).map((component) => ({
				...component,
				entitlementId: component.entitlementId ?? "",
			})),
		})),
		entitlements: snapshot.entitlements.map((entitlement) => ({
			...entitlement,
			costClasses: entitlement.costClasses ?? [],
		})),
	};
	requireEvidence(
		isJsonObject(input.budget),
		"a pinned budget snapshot is required",
	);
	money(input.nowMs, "nowMs");
	money(input.horizonEndMs, "horizonEndMs");
	money(input.maxObservationAgeMs, "maxObservationAgeMs");
	requireEvidence(
		input.horizonEndMs > input.nowMs,
		"planning horizon must be positive",
	);
	validateBudget(input.budget, input);
	const budgetPolicy =
		input.budgetPolicy === undefined
			? undefined
			: readBudgetPolicy(input.budgetPolicy);
	if (budgetPolicy)
		requireEvidence(
			budgetPolicy.currency === input.budget.currency,
			"shared policy currency differs from the financial authority",
		);
	const providerBudgets = new Map<string, HostingBudgetSnapshot>();
	for (const budget of input.providerBudgets) {
		validateBudget(budget, input);
		requireEvidence(
			namedFinancialField(budget.providerAccountId) &&
				!providerBudgets.has(budget.providerAccountId),
			"provider budget accounts must be unique",
		);
		requireEvidence(
			budget.tenantId === input.budget.tenantId &&
				budget.currency === input.budget.currency,
			"provider budget scope or currency differs from parent",
		);
		providerBudgets.set(budget.providerAccountId, budget);
	}
	const usages = new Map<string, HostingUsageBound>();
	for (const usage of input.usages) {
		requireEvidence(
			namedFinancialField(usage.resourceName) &&
				namedFinancialField(usage.unit) &&
				!usages.has(usage.resourceName),
			"resource usage bounds must be unique and named",
		);
		quantity(usage.expectedQuantity, "expectedQuantity");
		quantity(usage.boundedQuantity, "boundedQuantity");
		requireEvidence(
			usage.boundedQuantity >= usage.expectedQuantity,
			"usage bound is lower than expected usage",
		);
		usages.set(usage.resourceName, usage);
	}
	const entitlements = new Map<string, HostingEntitlement>();
	const available = new Map<string, Fraction>();
	for (const entitlement of input.entitlements) {
		requireEvidence(
			namedFinancialField(entitlement.id) &&
				namedFinancialField(entitlement.providerAccountId) &&
				namedFinancialField(entitlement.unit) &&
				!entitlements.has(entitlement.id),
			"entitlement IDs must be unique and account scoped",
		);
		if (entitlement.unit === "micros")
			money(entitlement.remainingQuantity, "monetary entitlement");
		else quantity(entitlement.remainingQuantity, "remaining entitlement");
		money(entitlement.validUntilMs, "entitlement expiry");
		requireEvidence(
			entitlement.currency === input.budget.currency,
			"entitlement currency differs from budget",
		);
		requireEvidence(
			entitlement.periodId === input.budget.periodId,
			"entitlement belongs to a different financial period",
		);
		requireEvidence(
			entitlement.costClasses.every(namedFinancialField),
			"entitlement cost classes must be named",
		);
		entitlements.set(entitlement.id, entitlement);
		available.set(entitlement.id, fraction(entitlement.remainingQuantity));
	}
	const quotes = new Map<string, HostingPriceQuote>();
	const quoteIds = new Set<string>();
	for (const quote of input.quotes) {
		const key = JSON.stringify([quote.resourceName, quote.definitionId]);
		requireEvidence(
			!quotes.has(key) && !quoteIds.has(quote.id),
			"quote identity is duplicated",
		);
		quotes.set(key, quote);
		quoteIds.add(quote.id);
	}
	const allocations: HostingResourceCommitment[] = [];
	const accountReserved = new Map<string, number>();
	let reservedMicros = 0;
	let expectedMicros = 0;
	let validUntilMs = Math.min(
		input.budget.validUntilMs,
		input.budget.periodEndMs,
	);
	function pinProviderWindow(payer: string) {
		const snapshot = providerBudgets.get(payer);
		if (snapshot)
			validUntilMs = Math.min(
				validUntilMs,
				snapshot.validUntilMs,
				snapshot.periodEndMs,
			);
	}
	let liabilityEndsAtMs = input.horizonEndMs;
	const existingExposure = hostingBudgetExposure(input.budget);
	function checkPolicy(
		costBoundMicros: number,
		charges: readonly HostingProviderCharge[],
		candidateEndMs = input.horizonEndMs,
	) {
		if (!budgetPolicy) return;
		const projectedAccounts = new Map<string, number>();
		for (const [payer, snapshot] of providerBudgets) {
			const candidate = charges.find(
				(charge) => charge.providerAccountId === payer,
			);
			projectedAccounts.set(
				payer,
				sumMoney(
					hostingBudgetExposure(snapshot),
					accountReserved.get(payer) ?? 0,
					candidate?.reservedMicros ?? 0,
				),
			);
		}
		const result = evaluateBudgetPolicy(budgetPolicy, {
			workload: "hosting",
			tenantId: input.budget.tenantId,
			budgetId: input.budget.budgetId,
			periodId: input.budget.periodId,
			policyRevision: input.budget.policyRevision,
			nowMs: input.nowMs,
			costBoundMicros,
			exposureMicros: existingExposure,
			boundKind: "conservative",
			phase: "plan",
			measurements: [
				{
					key: "work.duration",
					unit: "ms",
					value: Math.max(liabilityEndsAtMs, candidateEndMs) - input.nowMs,
				},
				...[...projectedAccounts].map(([target, value]) => ({
					key: "provider.cost",
					unit: "USD.micros",
					target,
					value,
				})),
			],
		});
		requireEvidence(result.ok, `${result.code}: ${result.reason}`);
	}
	checkPolicy(0, []);
	for (const constraint of budgetPolicy?.constraints ?? []) {
		if (
			constraint.key === "provider.cost" &&
			(constraint.workload === "*" || constraint.workload === "hosting")
		) {
			pinProviderWindow(constraint.target);
		}
	}

	function claimQuantity(value: Fraction): number {
		const scaled = (value[0] * 10n ** 324n) / value[1];
		const result = Number(`${scaled}e-324`);
		const represented = fraction(result);
		requireEvidence(
			represented[0] * value[1] === value[0] * represented[1],
			"entitlement claim cannot be represented exactly; normalize its billing unit first",
		);
		return result;
	}
	function evaluate(resourceName: string, definition: ResourceDefinition) {
		const quote = quotes.get(JSON.stringify([resourceName, definition.id]));
		const usage = usages.get(resourceName);
		try {
			requireEvidence(
				quote !== undefined && usage !== undefined,
				"fresh quote and bounded usage are required for every resource",
			);
			requireEvidence(
				quote.id.trim().length > 0 &&
					quote.providerAccountId.trim().length > 0 &&
					quote.source.trim().length > 0 &&
					quote.providerId === definition.providerId,
				"quote is missing provenance or has a foreign provider",
			);
			requireEvidence(
				quote.currency === input.budget.currency,
				"quote currency differs from budget",
			);
			for (const name of [
				"rateMicros",
				"observedAtMs",
				"validUntilMs",
				"liabilityEndsAtMs",
			])
				money(quote[name], `quote.${name}`);
			quantity(quote.minimumQuantity, "minimum billable quantity");
			requireEvidence(
				quote.observedAtMs <= input.nowMs &&
					input.nowMs - quote.observedAtMs <= input.maxObservationAgeMs &&
					quote.validUntilMs >= input.horizonEndMs,
				"quote does not cover the horizon or is stale",
			);
			requireEvidence(
				quote.liabilityEndsAtMs >= input.horizonEndMs &&
					quote.liabilityEndsAtMs <= input.budget.periodEndMs,
				"liability extends beyond funded period or omits the horizon",
			);

			const liabilityEnd = quote.liabilityEndsAtMs;
			const components = quote.components ?? [];
			const chargeProblem = hostingChargeProblem(quote, providerBudgets);
			if (chargeProblem !== undefined)
				throw new HostingPlanningError(chargeProblem);
			let expected = fraction(usage.expectedQuantity),
				bounded = fraction(usage.boundedQuantity);
			if (usage.unit === "time-ms") {
				const duration =
					PERIOD_MS.get(quote.billingUnit) ??
					(quote.billingUnit === "month" ? quote.billingPeriodMs : 0);
				requireEvidence(
					Number.isSafeInteger(duration) && duration > 0,
					"time quote needs an exact billing period",
				);
				expected = [expected[0], expected[1] * BigInt(duration)];
				bounded = [bounded[0], bounded[1] * BigInt(duration)];
			} else
				requireEvidence(
					usage.unit === quote.billingUnit,
					"quote and usage units are incomparable",
				);
			const minimumBill = fraction(quote.minimumQuantity);
			if (lessThan(expected, minimumBill)) expected = minimumBill;
			if (lessThan(bounded, minimumBill)) bounded = minimumBill;
			if (quote.roundUpQuantity) {
				expected = [ceil(expected), 1n];
				bounded = [ceil(bounded), 1n];
			}

			const remaining = new Map(available);
			const deductions = new Map<string, Fraction>();
			const entitlementClaims: HostingEntitlementClaim[] = [];
			const charges = new Map<string, HostingProviderCharge>();
			let primaryConsumed: Fraction = ZERO;
			let allocationValidUntilMs = quote.validUntilMs;
			function useEntitlement(
				id: string,
				accountId: string,
				costClass: string,
				desired: Fraction,
				primary: boolean,
			) {
				const entitlement = entitlements.get(id);
				requireEvidence(
					entitlement !== undefined &&
						entitlement.providerAccountId === accountId &&
						entitlement.periodId === input.budget.periodId &&
						entitlement.validUntilMs >=
							(primary ? input.horizonEndMs : liabilityEnd) &&
						(entitlement.definitionIds.length === 0 ||
							entitlement.definitionIds.includes(definition.id)),
					"entitlement is expired, foreign, wrong-period or does not cover the offering",
				);
				const classes = entitlement.costClasses ?? [];
				requireEvidence(
					primary
						? classes.length === 0 || classes.includes(costClass)
						: classes.includes(costClass),
					"entitlement does not cover this cost class",
				);
				requireEvidence(
					primary || entitlement.unit === "micros",
					"itemized component credits require monetary entitlement units",
				);
				const consumed = minimum(remaining.get(id) ?? ZERO, desired);
				const quantityValue = claimQuantity(consumed);
				remaining.set(
					id,
					positive(subtract(remaining.get(id) ?? ZERO, consumed)),
				);
				const previous = deductions.get(id) ?? ZERO;
				deductions.set(id, [
					previous[0] * consumed[1] + consumed[0] * previous[1],
					previous[1] * consumed[1],
				]);
				if (lessThan(ZERO, consumed)) {
					allocationValidUntilMs = Math.min(
						allocationValidUntilMs,
						entitlement.validUntilMs,
					);
					entitlementClaims.push({
						entitlementId: id,
						unit: entitlement.unit,
						quantity: quantityValue,
						costClass,
					});
				}
				return consumed;
			}
			function charge(
				accountId: string,
				expectedCost: number,
				boundedCost: number,
			): void {
				const previous = charges.get(accountId);
				charges.set(accountId, {
					providerAccountId: accountId,
					expectedMicros: sumMoney(previous?.expectedMicros ?? 0, expectedCost),
					reservedMicros: sumMoney(previous?.reservedMicros ?? 0, boundedCost),
				});
			}
			let usageExpected = multiplyRate(expected, quote.rateMicros),
				usageBounded = multiplyRate(bounded, quote.rateMicros);
			if (quote.entitlementId) {
				const entitlement = entitlements.get(quote.entitlementId);
				requireEvidence(
					entitlement !== undefined,
					"primary entitlement does not exist",
				);
				if (entitlement.unit === "micros") {
					primaryConsumed = useEntitlement(
						entitlement.id,
						quote.providerAccountId,
						"usage",
						[BigInt(usageBounded), 1n],
						true,
					);
					const credit = checkedMicros(ceil(primaryConsumed));
					usageExpected = Math.max(0, usageExpected - credit);
					usageBounded -= credit;
				} else {
					requireEvidence(
						entitlement.unit === quote.billingUnit,
						"entitlement and quote units differ",
					);
					primaryConsumed = useEntitlement(
						entitlement.id,
						quote.providerAccountId,
						"usage",
						bounded,
						true,
					);
					usageExpected = multiplyRate(
						positive(subtract(expected, primaryConsumed)),
						quote.rateMicros,
					);
					usageBounded = multiplyRate(
						positive(subtract(bounded, primaryConsumed)),
						quote.rateMicros,
					);
				}
			}
			charge(quote.providerAccountId, usageExpected, usageBounded);
			for (const component of components) {
				let expectedCost = component.expectedMicros,
					boundedCost = component.boundedMicros;
				if (component.entitlementId) {
					const consumed = useEntitlement(
						component.entitlementId,
						component.providerAccountId,
						component.costClass,
						[BigInt(boundedCost), 1n],
						false,
					);
					const credit = checkedMicros(ceil(consumed));
					expectedCost = Math.max(0, expectedCost - credit);
					boundedCost -= credit;
				}
				charge(component.providerAccountId, expectedCost, boundedCost);
			}
			const providerCharges = [...charges.values()].sort((left, right) =>
				left.providerAccountId.localeCompare(right.providerAccountId),
			);
			const expectedCost = sumMoney(
				...providerCharges.map((entry) => entry.expectedMicros),
			);
			const reservedCost = sumMoney(
				...providerCharges.map((entry) => entry.reservedMicros),
			);
			checkPolicy(
				sumMoney(reservedMicros, reservedCost),
				providerCharges,
				quote.liabilityEndsAtMs,
			);
			requireEvidence(
				sumMoney(reservedMicros, reservedCost) <=
					hostingBudgetHeadroom(input.budget),
				"aggregate budget exposure exceeds available allowance",
			);
			for (const entry of providerCharges) {
				const providerBudget = providerBudgets.get(entry.providerAccountId);
				requireEvidence(
					input.providerBudgets.length === 0 || providerBudget !== undefined,
					"charge billing account has no pinned ceiling",
				);
				if (providerBudget) {
					requireEvidence(
						quote.liabilityEndsAtMs <= providerBudget.periodEndMs,
						"liability extends beyond the funded provider account period",
					);
					requireEvidence(
						sumMoney(
							accountReserved.get(entry.providerAccountId) ?? 0,
							entry.reservedMicros,
						) <= hostingBudgetHeadroom(providerBudget),
						"provider account budget is exhausted",
					);
				}
			}
			const allocation: HostingResourceCommitment = {
				resourceName,
				definitionId: definition.id,
				quoteId: quote.id,
				providerAccountId: quote.providerAccountId,
				entitlementId: quote.entitlementId,
				expectedMicros: expectedCost,
				reservedMicros: reservedCost,
				reservedEntitlementQuantity: claimQuantity(primaryConsumed),
				providerCharges,
				entitlementClaims,
			};
			return {
				ok: true as const,
				allocation,
				quote,
				deductions,
				allocationValidUntilMs,
			};
		} catch (error) {
			if (!(error instanceof HostingPlanningError)) throw error;
			return { ok: false as const, reason: error.message };
		}
	}
	function commit(
		resourceName: string,
		definition: ResourceDefinition,
	): HostingResourceCommitment {
		requireEvidence(
			!allocations.some(
				(allocation) => allocation.resourceName === resourceName,
			),
			"resource cannot consume allowance twice",
		);
		const result = evaluate(resourceName, definition);
		requireEvidence(result.ok, result.ok ? "" : result.reason);
		const { allocation, quote, deductions } = result;
		allocations.push(allocation);
		reservedMicros = sumMoney(reservedMicros, allocation.reservedMicros);
		expectedMicros = sumMoney(expectedMicros, allocation.expectedMicros);
		for (const charge of allocation.providerCharges) {
			pinProviderWindow(charge.providerAccountId);
			accountReserved.set(
				charge.providerAccountId,
				sumMoney(
					accountReserved.get(charge.providerAccountId) ?? 0,
					charge.reservedMicros,
				),
			);
		}
		for (const [id, consumed] of deductions)
			available.set(
				id,
				positive(subtract(available.get(id) ?? ZERO, consumed)),
			);
		validUntilMs = Math.min(validUntilMs, result.allocationValidUntilMs);
		liabilityEndsAtMs = Math.max(liabilityEndsAtMs, quote.liabilityEndsAtMs);
		return structuredClone(allocation);
	}
	function commitment(): HostingPlanCommitment {
		const budget = input.budget;
		const body = {
			budgetId: budget.budgetId,
			tenantId: budget.tenantId,
			scopeId: budget.scopeId,
			periodId: budget.periodId,
			policyRevision: budget.policyRevision,
			ledgerSeq: budget.ledgerSeq,
			currency: budget.currency,
			expectedMicros,
			reservedMicros,
			validUntilMs,
			allocations: [...allocations],
		};
		const canonicalInput = {
			...input,
			quotes: [...input.quotes].sort((a, b) => a.id.localeCompare(b.id)),
			usages: [...input.usages].sort((a, b) =>
				a.resourceName.localeCompare(b.resourceName),
			),
			entitlements: [...input.entitlements].sort((a, b) =>
				a.id.localeCompare(b.id),
			),
			providerBudgets: [...input.providerBudgets].sort((a, b) =>
				a.providerAccountId.localeCompare(b.providerAccountId),
			),
		};
		const commitmentHash = `sha256:${createHash("sha256")
			.update(canonicalHostingEvidence({ ...body, evidence: canonicalInput }))
			.digest("hex")}`;
		return structuredClone({
			...body,
			evidence: canonicalInput,
			commitmentHash,
		});
	}
	return {
		evaluate: (name: string, definition: ResourceDefinition) =>
			structuredClone(evaluate(name, definition)),
		commit,
		commitment,
	};
}

export type HostingPlanningPass = ReturnType<typeof createHostingPlanningPass>;
