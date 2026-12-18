import {
	type ComparisonRequest,
	compareProviders,
	parseDecimal,
} from "@hobo/economics-calculator";
import { parseNetwork } from "./_generated/cue/data_models/parse.js";
import type {
	Network,
	Path,
	Resource,
} from "./_generated/cue/data_models/types.js";

export function quoteNetwork(network: Network, request: ComparisonRequest) {
	const n = parseNetwork(network);
	const charges = new Map<string, string>();
	for (const item of compareProviders(request)) {
		if (!n.resources.some((r) => r.id === item.id))
			throw new RangeError("unbound price");
		if (item.status !== "estimated")
			throw new RangeError(`uncertified price: ${item.status}`);
		const price = parseDecimal(item.cash);
		if (!price || price.coefficient < 0n || price.scale > 6)
			throw new RangeError("fixed price requires exact nonnegative micros");
		charges.set(
			item.id,
			String(price.coefficient * 10n ** BigInt(6 - price.scale)),
		);
	}
	return parseNetwork({
		...n,
		resources: n.resources.map((r) => ({
			...r,
			fixedMicros: charges.get(r.id) ?? r.fixedMicros,
		})),
	});
}
export function pathsBetween(
	resources: readonly Resource[],
	source: string,
	target: string,
	limit: number,
) {
	if (
		!Number.isSafeInteger(limit) ||
		limit < 1 ||
		!source ||
		!target ||
		source === target
	)
		throw new RangeError("invalid path bounds");
	if (new Set(resources.map((r) => r.id)).size !== resources.length)
		throw new RangeError("duplicate resource identifier");
	type Pending = {
		node: string;
		visited: Set<string>;
		hops: string[];
		previous: Pending | undefined;
	};
	let pending: Pending | undefined = {
		node: source,
		visited: new Set([source]),
		hops: [],
		previous: undefined,
	};
	const paths: Path[] = [];
	let work = 0;
	while (pending) {
		const state: Pending = pending;
		pending = state.previous;
		for (const r of resources) {
			if (r.from !== state.node || state.visited.has(r.to)) continue;
			if (++work > limit) throw new RangeError("incomplete path discovery");
			const [first, ...rest] = state.hops;
			const hops: [string, ...string[]] =
				first === undefined ? [r.id] : [first, ...rest, r.id];
			if (r.to === target) {
				if (paths.length === 4294967295)
					throw new RangeError("incomplete path discovery");
				try {
					paths.push({ id: JSON.stringify(hops), hops });
				} catch (error) {
					if (error instanceof RangeError)
						throw new RangeError("incomplete path discovery", { cause: error });
					throw error;
				}
			} else {
				const visited = new Set(state.visited);
				visited.add(r.to);
				pending = { node: r.to, visited, hops, previous: pending };
			}
		}
	}
	return paths;
}
