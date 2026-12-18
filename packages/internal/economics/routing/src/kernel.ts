export function plus(a: bigint, b: bigint) {
	return a + b;
}
export function times(a: bigint, b: bigint) {
	return a * b;
}
export function peak(a: bigint, b: bigint) {
	return a > b ? a : b;
}
export function within(a: bigint, b: bigint) {
	return a <= b ? 1n : 0n;
}
export function equal(a: bigint, b: bigint) {
	return a === b ? 1n : 0n;
}
