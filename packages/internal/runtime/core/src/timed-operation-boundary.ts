export function createTimedOperationBoundary(
	maxInFlight: number,
	timeoutMs: number,
) {
	if (
		!Number.isSafeInteger(maxInFlight) ||
		maxInFlight < 1 ||
		maxInFlight > 10_000 ||
		!Number.isSafeInteger(timeoutMs) ||
		timeoutMs < 1 ||
		timeoutMs > 300_000
	)
		throw new RangeError("Invalid timed operation limits");
	const schedule = setTimeout;
	const cancel = clearTimeout;
	const now = performance.now.bind(performance);
	let active = 0;
	const instant = (): number | undefined => {
		try {
			const value = now();
			return Number.isFinite(value) ? value : undefined;
		} catch {
			return undefined;
		}
	};
	return Object.freeze({
		occupied: () => active > 0,
		run<T>(capacity: T, uncertain: T, dispatch: () => Promise<T>): Promise<T> {
			if (active >= maxInFlight) return Promise.resolve(capacity);
			const start = instant();
			if (start === undefined || !Number.isFinite(start + timeoutMs))
				return Promise.resolve(uncertain);
			const deadline = start + timeoutMs;
			let last = start;
			const deadlineReached = () => {
				const current = instant();
				if (current === undefined || current < last) return true;
				last = current;
				return current >= deadline;
			};
			active++;
			let expired = false;
			return new Promise<T>((resolve) => {
				let timer: ReturnType<typeof schedule>;
				try {
					timer = schedule(() => {
						expired = true;
						resolve(uncertain);
					}, timeoutMs);
				} catch {
					active--;
					resolve(uncertain);
					return;
				}
				const finish = () => {
					active--;
					try {
						cancel(timer);
					} catch {}
				};
				if (expired || deadlineReached()) {
					finish();
					resolve(uncertain);
					return;
				}
				const work = Promise.resolve().then(() =>
					expired || deadlineReached() ? uncertain : dispatch(),
				);
				void work.then(
					(value) => {
						finish();
						resolve(expired || deadlineReached() ? uncertain : value);
					},
					() => {
						finish();
						resolve(uncertain);
					},
				);
			});
		},
	});
}
