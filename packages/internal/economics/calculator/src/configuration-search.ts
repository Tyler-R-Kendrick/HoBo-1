export type ConfigurationSearch<T> =
	| { status: "incomplete" | "infeasible" }
	| { status: "optimal"; cost: bigint; value: T };

export function searchConfigurations<T>(
	limit: number,
	evaluate: (
		choose: (count: number) => number,
	) => { cost: bigint; value: T } | undefined,
): ConfigurationSearch<T> {
	return minimize(limit, evaluate, (a, b) => a.cost < b.cost);
}

export function minimize<T extends { cost: bigint; value: unknown }>(
	limit: number,
	evaluate: (choose: (count: number) => number) => T | undefined,
	less: (a: T, b: T) => boolean,
): ({ status: "optimal" } & T) | { status: "incomplete" | "infeasible" } {
	if (!Number.isSafeInteger(limit) || limit < 1)
		throw new RangeError("invalid configuration limit");
	const path = new Map<bigint, number>();
	let required = 0n;
	let best: T | undefined;
	for (let visit = 0; visit < limit; visit++) {
		let depth = 0n;
		let advance = -1n;
		const candidate = evaluate((count) => {
			const index = path.get(depth) ?? 0;
			if (!Number.isSafeInteger(count) || index >= count)
				throw new RangeError("invalid configuration branch");

			if (index + 1 < count) advance = depth;
			depth++;
			return index;
		});
		if (depth < required)
			throw new Error("configuration prefix changed during replay");
		if (candidate && (!best || less(candidate, best))) best = candidate;
		if (advance < 0n)
			return best ? { ...best, status: "optimal" } : { status: "infeasible" };
		required = advance + 1n;
		for (const key of path.keys()) if (key >= required) path.delete(key);
		path.set(advance, (path.get(advance) ?? 0) + 1);
	}
	return { status: "incomplete" };
}
