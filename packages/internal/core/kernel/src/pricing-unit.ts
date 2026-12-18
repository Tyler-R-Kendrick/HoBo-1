export const MAX_PRICING_UNIT_LENGTH = 128;

export function isUnavailablePricingUnit(unit: string): boolean {
	if (unit.length > MAX_PRICING_UNIT_LENGTH) return true;
	const normalized = unit.trim();
	return normalized.length === 0 || normalized.toLowerCase() === "unknown";
}
