import { type Network, parseNetwork, route } from "@hobo/economics-routing";
import { type BudgetServiceOffer, netOfferMicros } from "./budget-target.js";
import type { FleetDecision } from "./policy.js";
import type { FleetRoute } from "./routing.js";

export {
	type Network,
	parseNetwork,
	pathsBetween,
	quoteNetwork,
	route,
	simulate,
	summarize,
} from "@hobo/economics-routing";

function single(network: Network) {
	const n = parseNetwork(network);
	if (n.demands.length !== 1) throw new RangeError("expected one service");
	for (const p of n.demands[0].paths)
		if (p.hops.at(-1) !== p.id)
			throw new RangeError("path must end at its named backend");
	return n;
}
export function selectNetworkTarget<T extends BudgetServiceOffer>(
	network: Network,
	offers: ReadonlyMap<string, T>,
) {
	const n = single(network),
		demand = n.demands[0];
	if (demand.writer)
		throw new RangeError("use a fenced fleet decision for writes");
	const prices = new Map<string, { cost: string; healthy: boolean }>();
	for (const path of demand.paths) {
		const offer = offers.get(path.id);
		if (!offer) throw new RangeError("missing backend offer");
		prices.set(path.id, {
			cost: String(netOfferMicros(offer)),
			healthy: offer.healthy,
		});
	}
	const priced = parseNetwork({
		...n,
		resources: n.resources.map((r) => {
			const p = prices.get(r.id);
			return p
				? { ...r, fixedMicros: p.cost, healthy: r.healthy && p.healthy }
				: r;
		}),
	});
	const decision = route(priced);
	if (decision.status !== "optimal")
		return { decision, selected: undefined, contingencies: undefined };
	const contingencies = decision.plan.scenarios.map((e) => {
		const path = e.routes[0]?.path;
		return {
			event: e.event,
			offer: path === undefined ? undefined : offers.get(path),
		};
	});
	return { decision, selected: contingencies[0]?.offer, contingencies };
}

export function admitFleetTransition(
	network: Network,
	decision: FleetDecision | FleetRoute,
) {
	const n = single(network);
	const d = n.demands[0];
	if (decision.action !== "switch" && decision.action !== "failover")
		return false;
	if (
		!Number.isSafeInteger(decision.decidedAtMs) ||
		decision.decidedAtMs < 0 ||
		BigInt(decision.decidedAtMs) / 1000n !== BigInt(n.now) ||
		!decision.target ||
		!decision.candidates.some(
			(c) =>
				c.backend === decision.target &&
				c.eligible === true &&
				(!("writer" in decision) ||
					decision.action !== "failover" ||
					("lagMs" in c &&
						Number.isSafeInteger(decision.lossWindowMs) &&
						c.lagMs === decision.lossWindowMs)),
		)
	)
		return false;
	const current = "writer" in decision ? decision.writer : decision.active;
	if (!current || current !== d.incumbent || current === decision.target)
		return false;
	if ("writer" in decision) {
		if (!d.writer || d.epoch !== decision.epoch) return false;
		const loss = decision.lossWindowMs ?? 0;
		if (!Number.isSafeInteger(loss) || loss < 0) return false;
		const path = d.paths.find((p) => p.id === decision.target);
		if (
			!path ||
			path.epoch !== decision.epoch + 1 ||
			path.lagMs === undefined ||
			path.lagMs < loss
		)
			return false;
	} else if (d.writer) return false;
	const result = route(n);
	return (
		result.status === "optimal" &&
		result.plan.scenarios[0]?.routes[0]?.path === decision.target
	);
}
