import { isDeepStrictEqual } from "node:util";

import fc from "fast-check";

export { fc };

export type Comparator<T> = (left: T, right: T) => number;

export interface OrderLawOptions<T> {
	readonly equals?: (left: T, right: T) => boolean;
	readonly parameters?: fc.Parameters<unknown>;
}

function signOf(value: number): -1 | 0 | 1 {
	if (value < 0) return -1;
	return value > 0 ? 1 : 0;
}

function checked<T>(compare: Comparator<T>): (left: T, right: T) => -1 | 0 | 1 {
	return (left, right) => {
		const result = compare(left, right);
		if (!Object.is(Number(result), result) || Number.isNaN(result)) {
			throw new TypeError(
				`comparator returned ${String(result)}, not a number`,
			);
		}
		return signOf(result);
	};
}

function parameters<T>(options: OrderLawOptions<T>): fc.Parameters<unknown> {
	return { includeErrorInReport: true, ...options.parameters };
}

function samplesWithRepeats<T>(
	arbitrary: fc.Arbitrary<T>,
): fc.Arbitrary<readonly T[]> {
	return fc
		.array(arbitrary, { minLength: 2, maxLength: 6 })
		.chain((values) =>
			fc.subarray(values).map((repeated) => values.concat(repeated)),
		);
}

export function assertSortStableAndIdempotent<T>(
	compare: Comparator<T>,
	arbitrary: fc.Arbitrary<T>,
	options: OrderLawOptions<T> = {},
): void {
	const sign = checked(compare);
	fc.assert(
		fc.property(fc.array(arbitrary, { maxLength: 24 }), (values) => {
			const tagged = values.map((value, index) => ({ value, index }));
			const sorted = [...tagged].sort((left, right) =>
				sign(left.value, right.value),
			);
			for (let index = 1; index < sorted.length; index += 1) {
				const before = sorted[index - 1];
				const after = sorted[index];
				if (before === undefined || after === undefined) continue;
				const relation = sign(before.value, after.value);
				if (relation > 0) throw new Error("sorted output is out of order");
				if (relation === 0 && before.index > after.index)
					throw new Error("sort is not stable");
			}
			const once = sorted.map(({ value }) => value);
			const twice = [...once].sort(sign);
			if (!twice.every((value, index) => Object.is(value, once[index]))) {
				throw new Error("sorting a sorted array changed it");
			}
		}),
		parameters(options),
	);
}

export function assertTotalOrder<T>(
	compare: Comparator<T>,
	arbitrary: fc.Arbitrary<T>,
	options: OrderLawOptions<T> = {},
): void {
	const sign = checked(compare);
	const equals = options.equals ?? isDeepStrictEqual;
	fc.assert(
		fc.property(samplesWithRepeats(arbitrary), (values) => {
			for (const a of values) {
				if (sign(a, a) !== 0) throw new Error("comparator is not reflexive");
				for (const b of values) {
					const forward = sign(a, b);
					if (forward !== -sign(b, a))
						throw new Error("comparator is not antisymmetric");
					if ((forward === 0) !== equals(a, b)) {
						throw new Error("comparator disagrees with equality");
					}
					for (const c of values) {
						if (forward <= 0 && sign(b, c) <= 0 && sign(a, c) > 0) {
							throw new Error("comparator is not transitive");
						}
					}
				}
			}
		}),
		parameters(options),
	);
	assertSortStableAndIdempotent(compare, arbitrary, options);
}
