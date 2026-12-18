import { expect, it } from "vitest";
import { formatDecimal, parseDecimal, prorate } from "../src/index.js";

const decimal = (value: string) => {
	const parsed = parseDecimal(value);
	if (!parsed) throw new Error(`invalid decimal ${value}`);
	return parsed;
};

it.each([
	["3", "2", "3", "2"],
	["1", "2", "3", "0.666666666666666667"],
	["2", "1", "3", "0.666666666666666667"],
	["4", "3", "4", "3"],
])(
	"prorates %s consumed of acquisition %s over face %s to %s",
	(consumed, acquisition, face, basis) => {
		const result = prorate(
			decimal(consumed),
			decimal(acquisition),
			decimal(face),
		);
		expect(result && formatDecimal(result)).toBe(basis);
	},
);

it("leaves a zero face unpriced", () => {
	expect(prorate(decimal("1"), decimal("2"), decimal("0"))).toBeUndefined();
});
