import type { FinancialPlan } from "@hobo/iac-alchemy";
import { expectPricingCoverage } from "../../../../iac/alchemy/test/yard-plan.js";
export function expectCompleteCloudflarePricing(
	plan: FinancialPlan,
	resourceIds: readonly string[],
): void {
	expectPricingCoverage(
		plan,
		resourceIds.map((id) => [id, "4"]),
		"synthetic",
	);
}
