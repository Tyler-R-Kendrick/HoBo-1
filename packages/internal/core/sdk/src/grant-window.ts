type TimePredicates<Time, Verdict> = {
	readonly all: (...terms: Verdict[]) => Verdict;
	readonly not: (term: Verdict) => Verdict;
	readonly less: (a: Time, b: Time) => Verdict;
};

export function withinGrant<Time, Verdict>(
	ops: TimePredicates<Time, Verdict>,
	issued: Time,
	expires: Time,
	at: Time,
	revoked: Verdict,
): Verdict {
	return ops.all(
		ops.not(revoked),
		ops.not(ops.less(at, issued)),
		ops.less(at, expires),
	);
}

const clockPredicates = {
	all: (...terms: boolean[]) => terms.every(Boolean),
	not: (value: boolean) => !value,
	less: (left: number, right: number) => left < right,
};

export function grantWindow(
	issued: number,
	expires: number,
	at: number,
	revoked: boolean,
) {
	return withinGrant(clockPredicates, issued, expires, at, revoked);
}

export function observedAfterDispatch<Time, Verdict>(
	ops: TimePredicates<Time, Verdict>,
	dispatched: Time,
	measured: Time,
	now: Time,
) {
	return ops.all(
		ops.not(ops.less(measured, dispatched)),
		ops.not(ops.less(now, measured)),
	);
}
export function dispatchWindow(
	dispatched: number,
	measured: number,
	now: number,
) {
	return observedAfterDispatch(clockPredicates, dispatched, measured, now);
}
