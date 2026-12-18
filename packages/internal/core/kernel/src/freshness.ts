export const LATEST_EPOCH_MS = 8_640_000_000_000_000;

function isEpochMs(value: number): boolean {
	return Number.isFinite(value) && value >= 0 && value <= LATEST_EPOCH_MS;
}

export function isFresh(
	stampMs: number,
	nowMs: number,
	ttlMs: number,
	skewMs: number,
): boolean {
	if (!isEpochMs(stampMs) || !isEpochMs(nowMs)) return false;
	if (!isEpochMs(ttlMs) || !isEpochMs(skewMs)) return false;
	const ageMs = nowMs - stampMs;
	return ageMs >= -skewMs && ageMs < ttlMs;
}

export function boundedExpiryMs(
	nowMs: number,
	ttlMs: number,
	sourceExpiryMs: number,
): number {
	if (!isEpochMs(nowMs) || !isEpochMs(ttlMs) || !isEpochMs(sourceExpiryMs))
		return 0;
	return Math.min(nowMs + ttlMs, sourceExpiryMs);
}
