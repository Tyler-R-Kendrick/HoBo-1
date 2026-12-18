export function dominates(
	a: bigint,
	b: bigint,
	c: bigint,
	x: bigint,
	y: bigint,
	z: bigint,
) {
	return !(a > x || b > y || c > z);
}
export function appendDigit(prefix: bigint, width: bigint, digit: bigint) {
	return prefix * width + digit;
}
export function outcome(seen: bigint, size: bigint, found: boolean) {
	return seen === size ? (found ? 3n : 2n) : found ? 1n : 0n;
}
