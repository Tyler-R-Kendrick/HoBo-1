import { create, fromJson } from "@bufbuild/protobuf";
import {
	type CommercialRequest,
	optimizeCommercialPlan,
	parseCommercialRequest,
} from "@hobo/economics-calculator";
import {
	type PricingAvailability,
	PricingAvailabilitySchema,
	type PricingModelScope,
	type QuoteScenario,
	QuoteScenarioSchema,
	type QuoteVector,
} from "./_generated/pricing_pb.js";
import { resolveRateCard } from "./catalog.js";
import {
	hasExplicitFixedChargeCoverage,
	hasExplicitUnreferencedFixedCoverage,
} from "./fixed-charge-coverage.js";
import {
	isBoundedPricingInput,
	isExactProtoMessage,
	isSupportedPricingRealm,
	type JsonValue,
} from "./json.js";
import { quoteScenario } from "./quote.js";
import { isQuoteVector } from "./types.js";

const cloneData = structuredClone;

export type DeveloperPricingScope = Omit<PricingModelScope, "$typeName">;

export type AvailabilityQuote =
	| {
			readonly ok: true;
			readonly quote: QuoteVector;
			readonly scenario: QuoteScenario;
			readonly source: "developer-supplied";
			readonly modelId: string;
			readonly revision: string;
	  }
	| { readonly ok: false; readonly code: string; readonly reason: string };

export function pricingUnavailable(reason: string): PricingAvailability {
	if (!isSupportedPricingRealm())
		throw new TypeError("unsupported pricing prototype environment");
	return create(PricingAvailabilitySchema, {
		state: { case: "unavailable", value: { reason } },
	});
}

export function parsePricingAvailability(
	value: JsonValue,
): PricingAvailability | undefined {
	if (!isBoundedPricingInput(value)) return undefined;
	try {
		return fromJson(PricingAvailabilitySchema, value);
	} catch {
		return undefined;
	}
}

export function developerPricing(
	scope: DeveloperPricingScope,
	scenario: QuoteScenario,
): PricingAvailability {
	if (!isSupportedPricingRealm())
		throw new TypeError("unsupported pricing prototype environment");
	if (!isBoundedPricingInput(scope) || !isBoundedPricingInput(scenario))
		throw new TypeError("invalid or unbounded developer pricing model");
	let stableScope: DeveloperPricingScope;
	let stableScenario: QuoteScenario;
	try {
		stableScope = cloneData(scope);
		stableScenario = cloneData(scenario);
	} catch {
		throw new TypeError("invalid developer pricing model");
	}
	if (
		!validDeveloperScope(stableScope) ||
		!isExactProtoMessage(QuoteScenarioSchema, stableScenario)
	)
		throw new TypeError(
			"developer pricing model contains unsupported or malformed data",
		);
	return create(PricingAvailabilitySchema, {
		state: {
			case: "developerModel",
			value: { scope: stableScope, scenario: stableScenario },
		},
	});
}

/* oxlint-disable anti-slop/no-runtime-typeof -- SAFETY: the scope is detached bounded data inspected before protobuf normalization. */
function validDeveloperScope(scope: DeveloperPricingScope): boolean {
	if (scope === null || typeof scope !== "object" || Array.isArray(scope))
		return false;
	const fields = Object.getOwnPropertyDescriptors(scope);
	const names = [
		"modelId",
		"revision",
		"tenantId",
		"providerId",
		"providerAccountRef",
		"productId",
	] as const;
	return (
		(!Object.hasOwn(fields, "$typeName") ||
			fields.$typeName?.value === "hobo.pricing.PricingModelScope") &&
		(!Object.hasOwn(fields, "$unknown") ||
			(Array.isArray(fields.$unknown?.value) &&
				fields.$unknown.value.length === 0)) &&
		Object.keys(fields).every(
			(key) =>
				key === "$typeName" ||
				key === "$unknown" ||
				names.some((name) => name === key),
		) &&
		names.every((name) => typeof fields[name]?.value === "string")
	);
}
/* oxlint-enable anti-slop/no-runtime-typeof */

function failed(code: string, reason: string): AvailabilityQuote {
	return { ok: false, code, reason };
}

function validName(value: string): boolean {
	return (
		value.length > 0 &&
		value.length <= 200 &&
		value.trim() === value &&
		!/[\p{Cc}]/u.test(value)
	);
}

export function quoteAvailablePricing(
	providerId: string,
	availability: PricingAvailability,
): AvailabilityQuote {
	if (!isSupportedPricingRealm())
		return failed(
			"PRICING_REALM_UNSUPPORTED",
			"pricing requires an unchanged standard Object.prototype",
		);
	if (!isBoundedPricingInput(availability))
		return failed(
			"PRICING_INPUT_TOO_LARGE",
			"pricing input exceeds the bounded data limits",
		);
	let stable: PricingAvailability;
	try {
		stable = cloneData(availability);
	} catch {
		return failed(
			"PRICING_MODEL_INVALID",
			"pricing availability contains unsupported or malformed data",
		);
	}
	if (!isBoundedPricingInput(stable))
		return failed(
			"PRICING_INPUT_TOO_LARGE",
			"pricing input exceeds the bounded data limits",
		);
	if (!isExactProtoMessage(PricingAvailabilitySchema, stable))
		return failed(
			"PRICING_MODEL_INVALID",
			"pricing availability contains unsupported or malformed data",
		);
	if (stable.state.case === "unavailable") {
		const reason = stable.state.value.reason;
		return validName(reason)
			? failed("PRICING_MODEL_UNAVAILABLE", reason)
			: failed("PRICING_MODEL_INVALID", "unavailable pricing needs a reason");
	}
	if (stable.state.case !== "developerModel") {
		return failed(
			"PRICING_MODEL_UNAVAILABLE",
			"pricing availability was not declared",
		);
	}
	const { scope, scenario } = stable.state.value;
	if (
		scope === undefined ||
		scenario === undefined ||
		![
			scope.modelId,
			scope.revision,
			scope.tenantId,
			scope.providerId,
			scope.providerAccountRef,
			scope.productId,
		].every(validName)
	) {
		return failed(
			"PRICING_MODEL_INVALID",
			"model scope and scenario are required",
		);
	}
	const { catalog, state, options } = scenario;
	if (providerId !== scope.providerId) {
		return failed(
			"PRICING_MODEL_SCOPE_MISMATCH",
			"model provider differs from the target",
		);
	}
	if (
		catalog === undefined ||
		state === undefined ||
		options === undefined ||
		state.completeness !== "complete" ||
		options.allowPartialFinancialState
	) {
		return failed(
			"INCOMPLETE_FINANCIAL_STATE",
			"a complete financial state is required for routing",
		);
	}
	if (state.tenantId !== scope.tenantId) {
		return failed(
			"PRICING_MODEL_SCOPE_MISMATCH",
			"model tenant differs from the financial state",
		);
	}
	const products = catalog.products.filter(
		(product) => product.id === scope.productId,
	);
	const product = products[0];
	if (
		products.length !== 1 ||
		product === undefined ||
		product.providerId !== scope.providerId
	) {
		return failed(
			"PRICING_MODEL_SCOPE_MISMATCH",
			"model product does not match the target provider",
		);
	}
	const dimensions = product.meters.map((meter) => meter.dimension);
	if (
		dimensions.some((dimension) => !validName(dimension)) ||
		new Set(dimensions).size !== dimensions.length ||
		scenario.candidate.length === 0
	) {
		return failed(
			"PRICING_MODEL_INCOMPLETE",
			"the target needs a workload and unambiguous meter declarations",
		);
	}
	for (const workload of [...scenario.baseline, ...scenario.candidate]) {
		const agreements = state.agreements.filter(
			(agreement) => agreement.id === workload.agreementRef,
		);
		const agreement = agreements[0];
		if (
			workload.productRef !== scope.productId ||
			agreements.length !== 1 ||
			agreement?.productId !== scope.productId ||
			agreement.tenantId !== scope.tenantId ||
			agreement.providerAccountRef !== scope.providerAccountRef
		) {
			return failed(
				"PRICING_MODEL_SCOPE_MISMATCH",
				"workload agreement differs from model scope",
			);
		}
		const measured = new Set(
			workload.usage.map((measurement) => measurement.dimension),
		);
		if (measured.size !== workload.usage.length) {
			return failed(
				"PRICING_MODEL_INCOMPLETE",
				"workload usage must not repeat a meter dimension",
			);
		}
		if (
			dimensions.some((dimension) => !measured.has(dimension)) ||
			[...measured].some((dimension) => !dimensions.includes(dimension))
		) {
			return failed(
				"PRICING_MODEL_INCOMPLETE",
				"workload usage must cover every declared meter, with no unmodeled dimensions",
			);
		}
	}
	const quote = quoteScenario(scenario);
	if (!isQuoteVector(quote))
		return failed(
			quote.code === "PRICING_FIXED_QUANTITY_UNAVAILABLE" ||
				quote.code === "PRICING_FIXED_SELECTOR_UNAVAILABLE"
				? "PRICING_MODEL_INCOMPLETE"
				: quote.code,
			quote.message,
		);
	if (
		!hasExplicitUnreferencedFixedCoverage(
			catalog,
			state.agreements,
			[...scenario.baseline, ...scenario.candidate],
			scenario.at,
			scenario.horizon,
		)
	)
		return failed(
			"PRICING_MODEL_INCOMPLETE",
			"an active agreement is missing a fixed-charge quantity",
		);
	for (const workload of [...scenario.baseline, ...scenario.candidate]) {
		const agreement = state.agreements.find(
			(entry) => entry.id === workload.agreementRef,
		);
		if (agreement === undefined)
			return failed(
				"PRICING_MODEL_INCOMPLETE",
				"workload agreement is missing",
			);
		const rateCard = resolveRateCard(
			catalog,
			agreement,
			scenario.at,
			scenario.horizon,
		);
		if (
			rateCard.charges.length === 0 ||
			rateCard.charges.some(
				(charge) =>
					charge.variant.case === undefined ||
					(charge.variant.case === "usage" &&
						!dimensions.includes(charge.variant.value.dimension)),
			) ||
			!hasExplicitFixedChargeCoverage(
				rateCard,
				agreement,
				workload,
				dimensions.length > 0,
			)
		) {
			return failed(
				"PRICING_MODEL_INCOMPLETE",
				"the rate card needs applicable charges and explicit quantities",
			);
		}
	}
	if (
		quote.unpriced.length > 0 ||
		quote.eligibility?.eligible !== true ||
		quote.incremental?.billed === undefined
	) {
		return failed(
			"PRICING_MODEL_INCOMPLETE",
			"the quote is not completely priced",
		);
	}
	return {
		ok: true,
		quote,
		scenario,
		source: "developer-supplied",
		modelId: scope.modelId,
		revision: scope.revision,
	};
}

type CommercialResult = ReturnType<typeof optimizeCommercialPlan>;
type Optimal = Extract<CommercialResult, { status: "optimal" }>;
type Scoped<T> = T & { readonly scope: DeveloperPricingScope };
export type CommercialEstimate =
	| Exclude<CommercialResult, Optimal>
	| (Omit<Optimal, "choice" | "comparisons" | "frontier"> & {
			readonly source: "developer-estimate";
			readonly choice: Scoped<Optimal["choice"]>;
			readonly comparisons: Scoped<Optimal["comparisons"][number]>[];
			readonly frontier: Scoped<Optimal["frontier"][number]>[];
	  });

export function compareCommercialPricing(
	tenantId: string,
	productId: string,
	scopes: readonly DeveloperPricingScope[],
	input: CommercialRequest,
): CommercialEstimate {
	if (!isSupportedPricingRealm() || !isBoundedPricingInput([scopes, input]))
		throw new TypeError("invalid or unbounded commercial pricing input");
	const bindings = cloneData(scopes);
	const request = parseCommercialRequest(cloneData(input));
	if (!Array.isArray(bindings) || bindings.length !== request.plans.length)
		throw new TypeError("each plan requires a pricing scope");
	const models = new Map<string, DeveloperPricingScope>();
	for (const scope of bindings) {
		if (
			!validDeveloperScope(scope) ||
			![
				scope.tenantId,
				scope.productId,
				scope.modelId,
				scope.revision,
				scope.providerId,
				scope.providerAccountRef,
			].every(validName) ||
			scope.tenantId !== tenantId ||
			scope.productId !== productId ||
			models.has(scope.modelId)
		)
			throw new TypeError("invalid, duplicate or mismatched commercial scope");
		models.set(scope.modelId, scope);
	}
	function binding(id: string) {
		const scope = models.get(id);
		if (!scope) throw new TypeError("missing commercial scope");
		return scope;
	}
	for (const plan of request.plans) binding(plan.id);
	const result = optimizeCommercialPlan(request);
	if (result.status !== "optimal") return result;
	return {
		...result,
		source: "developer-estimate",
		choice: { ...result.choice, scope: binding(result.choice.plan) },
		comparisons: result.comparisons.map((entry) => ({
			...entry,
			scope: binding(entry.plan),
		})),
		frontier: result.frontier.map((entry) => ({
			...entry,
			scope: binding(entry.plan),
		})),
	} as const;
}
