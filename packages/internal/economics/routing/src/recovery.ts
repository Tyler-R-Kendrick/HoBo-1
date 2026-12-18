export function mayPromote(
	voters: bigint,
	population: bigint,
	epoch: bigint,
	oldEpoch: bigint,
	lag: bigint,
	rpo: bigint,
	now: bigint,
	until: bigint,
	oldFailed: boolean,
	fenced: boolean,
	restored: boolean,
) {
	return (
		(now >= until || oldFailed) &&
		fenced &&
		restored &&
		epoch > oldEpoch &&
		voters + voters > population &&
		lag >= 0n &&
		lag <= rpo
	);
}
