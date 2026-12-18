export function requireNextSequence(previous: number, incoming: number): void {
	if (incoming !== previous + 1) {
		throw new RangeError("Routing view requires contiguous source events");
	}
}
