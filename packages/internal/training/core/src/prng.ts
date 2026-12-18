declare const positiveSafeIntegerBrand: unique symbol;
export type PositiveSafeInteger = number & {
	readonly [positiveSafeIntegerBrand]: true;
};

export function positiveSafeInteger(value: number): PositiveSafeInteger {
	if (!Number.isSafeInteger(value) || value < 1) {
		throw new RangeError("bound must be a positive safe integer");
	}
	return value as PositiveSafeInteger;
}

export interface SeededPrng {
	next(): number;
	nextInt(bound: PositiveSafeInteger): number;
}

export function createSeededPrng(seed: number): SeededPrng {
	if (!Number.isInteger(seed) || seed < 0 || seed > 0xffff_ffff) {
		throw new RangeError("seed must be an unsigned 32-bit integer");
	}
	let state = seed >>> 0;
	const next = (): number => {
		state = (state + 0x9e3779b9) >>> 0;
		let z = state;
		z = Math.imul(z ^ (z >>> 16), 0x21f0aaad);
		z = Math.imul(z ^ (z >>> 15), 0x735a2d97);
		z ^= z >>> 15;
		return (z >>> 0) / 0x1_0000_0000;
	};
	return {
		next,
		nextInt(bound: PositiveSafeInteger): number {
			return Math.floor(next() * bound);
		},
	};
}
