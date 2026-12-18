import { create, toJson } from "@bufbuild/protobuf";
import {
	catalogHashOf,
	EffectiveIntervalSchema,
	FixedChargeSchema,
	formatDecimal,
	type PricingCatalog,
	PricingCatalogSchema,
	parseDecimal,
	TierSchema,
} from "@hobo/economics-pricing";
import {
	type BillableDefinition,
	type BillingPlan,
	type BillingProduct,
	type Charge,
	type MeteredCharge,
	ProviderManifestSchema,
	type TierList,
} from "./_generated/provider_manifest_pb.js";
import {
	type ManifestIssue,
	type ParsedProviderManifest,
	parseProviderManifestJson,
	perUnitPrice,
} from "./parse.js";

export type UnratedPlan = {
	readonly productId: string;
	readonly planId: string;
	readonly chargeId: string;
	readonly model: string;
	readonly reason: string;
};

export type RatedPlan = {
	readonly productId: string;
	readonly planId: string;
	readonly productRef: string;
	readonly rateCardId: string;
};

export type DeclaredIncludedUsage = {
	readonly productId: string;
	readonly planId: string;
	readonly billable: string;
	readonly quantity: string;
	readonly unit: string;
	readonly reset: string;
};

export type BillingLowering = {
	readonly catalog: PricingCatalog;
	readonly rated: readonly RatedPlan[];
	readonly unrated: readonly UnratedPlan[];
	readonly included: readonly DeclaredIncludedUsage[];
};

export type PricingSupport =
	| {
			readonly status: "unavailable";
			readonly reason:
				| "NO_PRICING_MODEL"
				| "NO_RATEABLE_PLANS"
				| "INVALID_MANIFEST";
			readonly rated: readonly RatedPlan[];
			readonly unrated: readonly UnratedPlan[];
	  }
	| {
			readonly status: "unavailable";
			readonly reason: "INVALID_MANIFEST";
			readonly issues: readonly ManifestIssue[];
			readonly rated: readonly RatedPlan[];
			readonly unrated: readonly UnratedPlan[];
	  }
	| {
			readonly status: "partial" | "supported";
			readonly rated: readonly RatedPlan[];
			readonly unrated: readonly UnratedPlan[];
	  };

export function describePricingSupport(
	manifest: ParsedProviderManifest,
): PricingSupport {
	let lowered: BillingLowering | undefined;
	try {
		lowered = toPricingCatalog(manifest);
	} catch (error) {
		if (!(error instanceof InvalidPricingManifestError)) throw error;
		return {
			status: "unavailable",
			reason: "INVALID_MANIFEST",
			issues: error.issues,
			rated: [],
			unrated: [],
		};
	}
	if (lowered === undefined)
		return {
			status: "unavailable",
			reason: "NO_PRICING_MODEL",
			rated: [],
			unrated: [],
		};
	if (lowered.rated.length === 0)
		return {
			status: "unavailable",
			reason: "NO_RATEABLE_PLANS",
			rated: lowered.rated,
			unrated: lowered.unrated,
		};
	return {
		status: lowered.unrated.length === 0 ? "supported" : "partial",
		rated: lowered.rated,
		unrated: lowered.unrated,
	};
}

export class InvalidPricingManifestError extends Error {
	readonly issues: readonly ManifestIssue[];
	constructor(issues: readonly ManifestIssue[]) {
		super("provider manifest is no longer valid for pricing");
		this.name = "InvalidPricingManifestError";
		this.issues = Object.freeze(
			issues.map((issue) => Object.freeze({ ...issue })),
		);
	}
}

export function pricingProductRef(
	providerId: string,
	productId: string,
): string {
	return `${providerId}/${productId}`;
}

function tiers(list: TierList, currency: string) {
	let from = "0";
	return list.tiers.map((tier) => {
		const lowered = create(TierSchema, {
			from,
			flatAmount: {
				decimal: tier.flatFee === "" ? "0" : tier.flatFee,
				currency,
			},
			unitAmount: { decimal: tier.unitPrice, currency },
		});
		if (tier.upTo !== undefined) {
			lowered.to = tier.upTo;
			from = tier.upTo;
		}
		return lowered;
	});
}

function usagePrice(metered: MeteredCharge, currency: string) {
	const rate = metered.rate;
	switch (rate.case) {
		case "unitPrice":
			return {
				case: "perUnit" as const,
				value: { decimal: rate.value, currency },
			};
		case "package": {
			if (rate.value.whole) {
				return {
					case: "package" as const,
					value: {
						packageSize: rate.value.per,
						packageAmount: { decimal: rate.value.amount, currency },
						rounding: { scope: "period", multiple: "1", mode: "ceil" },
					},
				};
			}
			const amount = parseDecimal(rate.value.amount);
			const per = parseDecimal(rate.value.per);
			const unit =
				amount === undefined || per === undefined
					? undefined
					: perUnitPrice(amount, per);
			if (unit === undefined) {
				throw new Error("package rate is not an exact per-unit price");
			}
			return {
				case: "perUnit" as const,
				value: { decimal: formatDecimal(unit), currency },
			};
		}
		case "graduated":
		case "volume":
			return {
				case: rate.case,
				value: { tiers: tiers(rate.value, currency) },
			};
		default:
			throw new Error("metered charge has no rate");
	}
}

function chargeComponent(charge: Charge, currency: string) {
	const base = {
		id: charge.id,
		selectors: { ...charge.when },
		fallback: false,
		invoiceBehavior: "separate-line",
	};
	const model = charge.model;
	if (model.case === "recurring") {
		const fixed = create(FixedChargeSchema, {
			cadence: model.value.interval,
			timing: model.value.timing === "" ? "advance" : model.value.timing,
			amount: { decimal: model.value.amount, currency },
			proration: "none",
		});
		if (model.value.per !== "") fixed.quantityDimension = model.value.per;
		return { base, variant: { case: "fixed" as const, value: fixed } };
	}
	if (model.case === "metered") {
		return {
			base,
			variant: {
				case: "usage" as const,
				value: {
					dimension: model.value.billable,
					timing: model.value.timing === "" ? "arrears" : model.value.timing,
					price: usagePrice(model.value, currency),
				},
			},
		};
	}
	throw new Error(`charge ${charge.id} is not rateable`);
}

function meter(billable: BillableDefinition) {
	return {
		dimension: billable.id,
		unit: billable.unit,
		aggregation: billable.aggregation === "" ? "sum" : billable.aggregation,
		rounding: {
			scope: "period",
			multiple: billable.increment === "" ? "1" : billable.increment,
			mode: "ceil",
		},
	};
}

function productBillables(product: BillingProduct): readonly string[] {
	const ids = new Set(product.billables);
	for (const plan of product.plans) {
		for (const charge of plan.charges) {
			if (charge.model.case === "metered") ids.add(charge.model.value.billable);
			if (charge.model.case === "recurring" && charge.model.value.per !== "") {
				ids.add(charge.model.value.per);
			}
		}
	}
	return [...ids].sort();
}

function externalCharge(plan: BillingPlan): Charge | undefined {
	return plan.charges.find((charge) => charge.model.case === "external");
}

export function toPricingCatalog(
	manifest: ParsedProviderManifest,
): BillingLowering | undefined {
	let checked: ReturnType<typeof parseProviderManifestJson>;
	try {
		checked = parseProviderManifestJson(
			toJson(ProviderManifestSchema, manifest),
		);
	} catch {
		throw new InvalidPricingManifestError([
			{ path: "", message: "manifest could not be serialized" },
		]);
	}
	if (!checked.ok) throw new InvalidPricingManifestError(checked.issues);
	const billing = checked.manifest.billing;
	const providerId = checked.manifest.provider?.id;
	if (billing === undefined || providerId === undefined) return undefined;

	const billables = new Map(
		billing.billables.map((billable) => [billable.id, billable]),
	);
	const effective = create(EffectiveIntervalSchema, {
		start: billing.effectiveFrom,
	});
	if (billing.effectiveUntil !== undefined) {
		effective.end = billing.effectiveUntil;
	}
	const rated: RatedPlan[] = [];
	const unrated: UnratedPlan[] = [];
	const included: DeclaredIncludedUsage[] = [];
	const rateCards = [];

	for (const product of billing.products) {
		const productRef = pricingProductRef(providerId, product.id);
		for (const plan of product.plans) {
			for (const entry of plan.included) {
				included.push({
					productId: product.id,
					planId: plan.id,
					billable: entry.billable,
					quantity: entry.quantity,
					unit: billables.get(entry.billable)?.unit ?? "",
					reset: entry.reset === "" ? "monthly" : entry.reset,
				});
			}
			const external = externalCharge(plan);
			if (external !== undefined && external.model.case === "external") {
				unrated.push({
					productId: product.id,
					planId: plan.id,
					chargeId: external.id,
					model: external.model.value.model,
					reason: "PRICING_MODEL_UNSUPPORTED",
				});
				continue;
			}
			const rateCardId = `${productRef}/${plan.id}@${billing.version}`;
			rateCards.push({
				id: rateCardId,
				version: billing.version,
				currency: billing.currency,
				effective,
				charges: plan.charges.map((charge) =>
					chargeComponent(charge, billing.currency),
				),
			});
			rated.push({
				productId: product.id,
				planId: plan.id,
				productRef,
				rateCardId,
			});
		}
	}

	const catalog = create(PricingCatalogSchema, {
		schema: "hobo.pricing.catalog/v1",
		products: billing.products.map((product) => ({
			id: pricingProductRef(providerId, product.id),
			providerId,
			meters: productBillables(product).flatMap((id) => {
				const billable = billables.get(id);
				return billable === undefined ? [] : [meter(billable)];
			}),
		})),
		rateCards,
	});
	catalog.catalogHash = catalogHashOf(catalog);
	return { catalog, rated, unrated, included };
}
