export function slow(
	minimumMs: number,
	env: Readonly<Record<string, string | undefined>> = process.env,
): number {
	const floor = Number(env.HOBO_TEST_TIMEOUT);
	return Number.isFinite(floor) && floor > minimumMs ? floor : minimumMs;
}
