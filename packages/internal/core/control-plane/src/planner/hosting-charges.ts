import { isJsonString } from "@hobo/core/json";
import {
	HostingChargeComponentSchema,
	HostingPriceQuoteSchema,
} from "../_generated/hosting_planning_pb.js";
import type {
	HostingBudgetSnapshot,
	HostingChargeComponent,
	HostingPriceQuote,
} from "./hosting-budget.js";

export function namedFinancialField(value: string): boolean {
	return isJsonString(value) && value.trim().length > 0;
}

function hasUnknownField(
	record: HostingChargeComponent | HostingPriceQuote,
	fields:
		| typeof HostingChargeComponentSchema.field
		| typeof HostingPriceQuoteSchema.field,
): boolean {
	return Object.keys(record).some((key) => {
		if (key === "$unknown")
			return !Array.isArray(record.$unknown) || record.$unknown.length > 0;
		return key !== "$typeName" && !Object.hasOwn(fields, key);
	});
}

export function hostingChargeProblem(
	quote: HostingPriceQuote,
	providerBudgets: ReadonlyMap<string, HostingBudgetSnapshot>,
): string | undefined {
	if (hasUnknownField(quote, HostingPriceQuoteSchema.field)) {
		return "unsupported hosting quote field; itemize every fixed and transition charge";
	}
	const ids = new Set<string>();
	for (const component of quote.components ?? []) {
		if (hasUnknownField(component, HostingChargeComponentSchema.field)) {
			return "unsupported hosting charge component field";
		}
		if (
			!namedFinancialField(component.id) ||
			!namedFinancialField(component.costClass) ||
			!namedFinancialField(component.providerAccountId) ||
			ids.has(component.id)
		) {
			return "charge component needs a unique identity, billing owner and cost class";
		}
		ids.add(component.id);
		if (
			!Number.isSafeInteger(component.expectedMicros) ||
			component.expectedMicros < 0 ||
			!Number.isSafeInteger(component.boundedMicros) ||
			component.boundedMicros < component.expectedMicros
		) {
			return "charge component requires nonnegative whole micro-units and a conservative bound";
		}
		if (!providerBudgets.has(component.providerAccountId)) {
			return "every additional charge requires its billing account ceiling";
		}
	}
	return undefined;
}
