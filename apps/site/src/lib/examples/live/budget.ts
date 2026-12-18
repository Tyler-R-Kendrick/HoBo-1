import {
	compareProviders,
	parseComparisonRequest,
} from "@hobo/economics-calculator";

export function validBudget(cents: number) {
	return (
		Number.isFinite(cents) &&
		cents >= 0 &&
		cents <= 100 &&
		Number(cents.toFixed(4)) === cents
	);
}
export function chooseOffer<T>(
	offers: readonly T[],
	micros: (item: T) => number,
	cents: number,
	preferFirst = false,
) {
	if (!offers.length || !validBudget(cents)) return;
	const rows = compareProviders(
		parseComparisonRequest({
			at: Math.floor(Date.now() / 1000),
			budget: (cents / 100).toFixed(6),
			usage: [{ dimension: "job", unit: "run", quantity: "1" }],
			offers: offers.map((offer, index) => ({
				id: "route-" + String(index).padStart(4, "0"),
				currency: "USD",
				fixed: "0",
				rates: [
					{
						dimension: "job",
						unit: "run",
						per: "1",
						baseline: "0",
						mode: "graduated",
						settlement: "cash",
						bands: [
							{
								from: "0",
								price: (micros(offer) / 1_000_000).toFixed(6),
								flat: "0",
							},
						],
					},
				],
			})),
		}),
	);
	const allowed = rows.filter(
		(row) => row.status === "estimated" && row.withinBudget,
	);
	const pick =
		(preferFirst && allowed.find((row) => row.id === "route-0000")) ||
		allowed[0];
	return pick ? offers[Number(pick.id.slice(6))] : undefined;
}
