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
): CatalogPriceResult {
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
		(status === "verified-zero" && price.coefficient !== 0n) ||
		!isJsonString(unit) ||
		unit.trim().length === 0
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
	if (unit === "unknown")
		return {
			ok: false,
			code: "catalog-price-unavailable",
			message: "price unit is unknown",
		};
	return { ok: true, price };
}
