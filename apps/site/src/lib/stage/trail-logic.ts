export const chapters = [0, 0.328, 0.68, 1] as const;
export const clamp = (v: number, lo: number, hi: number) =>
	Math.min(hi, Math.max(lo, v));

type Stops = readonly [number, number, number, number];

export function interpolate(values: Stops, progress: number) {
	const t = clamp(progress, 0, 1);
	const i = Math.max(
		1,
		chapters.findIndex((stop) => stop >= t),
	);
	const fraction = (t - chapters[i - 1]) / (chapters[i] - chapters[i - 1]);
	return values[i - 1] + (values[i] - values[i - 1]) * fraction;
}

export function placement(cap: number, credit: boolean) {
	const lambda = credit ? 0 : 8;
	const worker = 3;
	if (lambda <= cap && lambda <= worker) return 0;
	if (worker <= cap) return 1;
	return 2;
}
