import { isUnavailablePricingUnit, MAX_PRICING_UNIT_LENGTH } from "@hobo/core";
import { isJsonString } from "@hobo/core/json";
import { type Decimal, parseDecimal } from "@hobo/economics-pricing";
import type { BrokerCatalogDefinition } from "./types.js";

export type CatalogPriceResult =
	| { readonly ok: true; readonly price: Decimal }
	| {
			readonly ok: false;
			readonly code: "catalog-price-unavailable" | "catalog-price-invalid";
			readonly message: string;
	  };

export function assessCatalogPrice(
	status: BrokerCatalogDefinition["cost"]["pricingStatus"],
	priceText: string,
	unit: string,
	sku: string,
): CatalogPriceResult {
	if (!isJsonString(unit) || unit.length > MAX_PRICING_UNIT_LENGTH)
		return {
			ok: false,
			code: "catalog-price-invalid",
			message: "price unit must be a string of at most 128 UTF-16 code units",
		};
	if (!isJsonString(priceText) || priceText.length > 128 || !isJsonString(sku))
		return {
			ok: false,
			code: "catalog-price-invalid",
			message:
				"price and SKU must be strings, and price must be at most 128 characters",
		};
	if (status === "unknown")
		return {
			ok: false,
			code: "catalog-price-unavailable",
			message: "price is unknown",
		};
	if (
		status !== undefined &&
		status !== "estimate" &&
		status !== "verified-zero"
	)
		return {
			ok: false,
			code: "catalog-price-invalid",
			message: "pricing status is invalid",
		};
	if (!sku.trim() || isUnavailablePricingUnit(unit) || !priceText.trim())
		return {
			ok: false,
			code: "catalog-price-unavailable",
			message: "catalog price terms are incomplete",
		};
	let price: Decimal | undefined;
	try {
		price =
			isJsonString(priceText) && priceText.length <= 128
				? parseDecimal(priceText)
				: undefined;
	} catch {
		price = undefined;
	}
	if (
		!price ||
		price.coefficient < 0n ||
		(status === "verified-zero" && price.coefficient !== 0n)
	)
		return {
			ok: false,
			code: "catalog-price-invalid",
			message: "price must be a nonnegative decimal with a unit",
		};
	if (price.coefficient === 0n && status !== "verified-zero")
		return {
			ok: false,
			code: "catalog-price-unavailable",
			message: "zero price is not verified",
		};
	return { ok: true, price };
}
