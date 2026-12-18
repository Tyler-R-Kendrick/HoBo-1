import type {
	ResourcePricingDeclaration,
	SdkResourceDefinition,
} from "../src/resource.js";

type Assert<Condition extends true> = Condition;
export type UnknownMayOmitTerms = Assert<
	{ pricingStatus: "unknown" } extends ResourcePricingDeclaration ? true : false
>;
export type EstimatesRequireTerms = Assert<
	{ pricingStatus: "estimate" } extends ResourcePricingDeclaration
		? false
		: true
>;
export type UnknownRejectsNumericPrice = Assert<
	{
		pricingStatus: "unknown";
		marginalPrice: "1";
	} extends ResourcePricingDeclaration
		? false
		: true
>;
export type ResultStatusIsRequired = Assert<
	undefined extends SdkResourceDefinition["cost"]["pricingStatus"]
		? false
		: true
>;
export type UnknownResultExists = Assert<
	[
		Extract<SdkResourceDefinition["cost"], { pricingStatus: "unknown" }>,
	] extends [never]
		? false
		: true
>;
export type UnknownResultHasNoPrice = Assert<
	Extract<
		SdkResourceDefinition["cost"],
		{ pricingStatus: "unknown" }
	>["marginalPrice"] extends ""
		? true
		: false
>;

export const unpricedResource = {
	type: "kv",
	with: { providerId: "example", cost: { pricingStatus: "unknown" } },
} satisfies import("../src/resource.js").DefineResourceSpec;

export function exposesPricing(resource: SdkResourceDefinition): boolean {
	if (resource.cost.pricingStatus === "unknown") {
		const absentPrice: "" = resource.cost.marginalPrice;
		return absentPrice !== "";
	}
	return resource.cost.marginalPrice.length > 0;
}
