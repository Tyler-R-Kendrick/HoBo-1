import { compareDecimal, parseDecimal } from "@hobo/economics-calculator";
import { parseNetwork } from "./_generated/cue/data_models/parse.js";
import type { Network } from "./_generated/cue/data_models/types.js";
import { route } from "./solver.js";

export type RoutePlan = NonNullable<ReturnType<typeof route>["plan"]>;
export function summarize(input: Network, plan: RoutePlan) {
	const network = parseNetwork(input);
	if (
		plan.scenarios.length !== network.events.length ||
		network.events.reduce((mass, e) => mass + e.probabilityBps, 0) !== 10000
	)
		throw new RangeError("incomplete probability distribution");
	const samples = plan.scenarios.map((s, i) => {
		const e = network.events[i];
		if (!e || s.event !== e.id)
			throw new RangeError("scenario evidence mismatch");
		return {
			value: s.served ? s.latencyMs : undefined,
			weight: e.probabilityBps,
		};
	});
	function order(a: string, b: string) {
		const x = parseDecimal(a),
			y = parseDecimal(b);
		if (!x || !y) throw new RangeError("invalid latency");
		return compareDecimal(x, y);
	}
	samples.sort((a, b) =>
		a.value === undefined
			? b.value === undefined
				? 0
				: 1
			: b.value === undefined
				? -1
				: order(a.value, b.value),
	);
	function percentile(rank: number) {
		let mass = 0;
		for (const s of samples) {
			mass += s.weight;
			if (mass >= rank) return s.value ?? "outage";
		}
		throw new RangeError("incomplete probability distribution");
	}
	return {
		expectedMicros: plan.expectedMicros,
		p95Ms: percentile(9500),
		p99Ms: percentile(9900),
		worstServedMs: plan.worstLatencyMs,
		availabilityBps: 10000 - plan.unavailableBps,
		reserved: plan.reserved.slice(),
	};
}

export function simulate(snapshots: readonly Network[], dwellSeconds: number) {
	if (!Number.isSafeInteger(dwellSeconds) || dwellSeconds < 0)
		throw new RangeError("invalid dwell");
	let last = -1;
	const active = new Map<string, { id: string; until: number }>();
	return snapshots.map((snapshot) => {
		const n = parseNetwork(snapshot);
		if (n.now <= last) throw new RangeError("snapshots must be chronological");
		last = n.now;
		const stateless = new Set(
			n.demands.filter((d) => !d.writer).map((d) => d.id),
		);
		for (const id of active.keys()) if (!stateless.has(id)) active.delete(id);
		const network = parseNetwork({
			...n,
			demands: n.demands.map((d) => {
				const prior = active.get(d.id);
				if (d.writer || !prior || !d.paths.some((p) => p.id === prior.id))
					return d;
				return {
					...d,
					incumbent: prior.id,
					lockedUntil: Math.max(prior.until, d.lockedUntil ?? 0),
				};
			}),
		});
		const decision = route(network);
		if (decision.status === "optimal") {
			for (const assignment of decision.plan.scenarios[0]?.routes ?? []) {
				if (!stateless.has(assignment.demand)) continue;
				const prior = active.get(assignment.demand);
				if (prior?.id !== assignment.path) {
					if (n.now + dwellSeconds > 4294967295)
						throw new RangeError("dwell expiry outside observation range");
					active.set(assignment.demand, {
						id: assignment.path,
						until: n.now + dwellSeconds,
					});
				}
			}
		}
		return { at: n.now, decision };
	});
}
