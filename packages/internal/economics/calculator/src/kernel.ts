export function ratioLess(a: bigint, b: bigint, c: bigint, d: bigint) {
	return a * d < c * b;
}
export function roundingOffset(r: bigint, d: bigint, mode: bigint) {
	return mode === 0n
		? r > 0n
			? 1n
			: 0n
		: mode === 1n
			? r < 0n
				? -1n
				: 0n
			: 2n * r >= d
				? 1n
				: 2n * r <= -d
					? -1n
					: 0n;
}
export function takeAvailable(a: bigint, b: bigint) {
	return a < b ? a : b;
}
export function peakAfter(a: bigint, b: bigint) {
	return a > b ? a : b;
}
export function cashFlow(a: bigint, direction: bigint, fx: bigint) {
	return direction * a * fx;
}
export function tailShare(p: bigint, prefix: bigint, mass: bigint) {
	return prefix >= mass ? 0n : p < mass - prefix ? p : mass - prefix;
}
export function addAligned(a: bigint, b: bigint) {
	return a + b;
}
export function subtractAligned(a: bigint, b: bigint) {
	return a - b;
}
export function product(a: bigint, b: bigint) {
	return a * b;
}
export function compareAligned(a: bigint, b: bigint) {
	return a < b ? -1n : a > b ? 1n : 0n;
}

export function validAt(t: bigint, a: bigint, b: bigint) {
	return a <= t && t < b;
}
export function recent(t: bigint, now: bigint, span: bigint) {
	return t > now - span;
}
export function inBand(low: bigint, high: bigint) {
	return low >= 0n && high < 0n;
}
export function rebateDue(delta: bigint, net: bigint) {
	return delta < 0n && net < 0n;
}
export function freeRemaining(a: bigint, used: bigint) {
	return used >= a ? 0n : a - used;
}
export function affordable(wire: bigint, divisor: bigint, bound: bigint) {
	return wire * divisor <= bound;
}
export function payable(
	duration: bigint,
	reserved: bigint,
	rate: bigint,
	scale: bigint,
) {
	return ((duration - reserved) * rate + scale - 1n) / scale;
}
export function midpoint(lo: bigint, hi: bigint) {
	return (lo + hi) / 2n;
}
