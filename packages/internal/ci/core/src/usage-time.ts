import { z } from "zod";

const usageInstant = z.iso.datetime({ offset: true });

function subMillis(instant: string): string {
	return /\.\d{3}(\d+)/u.exec(instant)?.[1] ?? "";
}

export function ciUsageCeilingMs(instant: string): number {
	return Date.parse(instant) + Number(/[1-9]/u.test(subMillis(instant)));
}

export function shiftCiUsageInstant(
	instant: string,
	offsetMs: number,
): string | undefined {
	if (!usageInstant.safeParse(instant).success) return undefined;
	const shifted = new Date(Date.parse(instant) + offsetMs);
	if (!Number.isFinite(shifted.getTime())) return undefined;
	const fraction = subMillis(instant).replace(/0+$/u, "");
	return `${shifted.toISOString().slice(0, -1)}${fraction}Z`;
}

export function compareCiUsageInstants(
	instant: string,
	limit: string,
	offsetMs = 0,
): number | undefined {
	if (
		!usageInstant.safeParse(instant).success ||
		!usageInstant.safeParse(limit).success
	)
		return undefined;
	const time = Date.parse(instant) + offsetMs;
	const bound = Date.parse(limit);
	if (time !== bound) return time - bound;

	const fraction = subMillis(instant);
	const boundFraction = subMillis(limit);
	const precision = Math.max(fraction.length, boundFraction.length);
	return fraction
		.padEnd(precision, "0")
		.localeCompare(boundFraction.padEnd(precision, "0"), "en");
}

export function ciUsageAtOrBefore(
	instant: string,
	limit: string,
	offsetMs = 0,
): boolean {
	const order = compareCiUsageInstants(instant, limit, offsetMs);
	return order !== undefined && order <= 0;
}

export function validCiUsageWindow(
	createdAt: string,
	completedAt: string,
	reportedAt: string,
): boolean {
	return (
		ciUsageAtOrBefore(createdAt, completedAt) &&
		ciUsageAtOrBefore(completedAt, reportedAt)
	);
}
