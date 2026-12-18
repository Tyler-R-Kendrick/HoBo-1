import { createSeededPrng } from "../src/index.js";

export function unbrandedBoundsCannotBeDrawn() {
	const prng = createSeededPrng(1);
	// @ts-expect-error
	prng.nextInt(0);
	// @ts-expect-error
	prng.nextInt(3);
}
