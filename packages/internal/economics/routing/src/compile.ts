import { parseNetwork } from "./_generated/cue/data_models/parse.js";
import type {
	Event,
	Network,
	Resource,
} from "./_generated/cue/data_models/types.js";
import { Program } from "./program.js";
import { mayPromote } from "./recovery.js";
import { Tape } from "./tape.js";

export type Check = {
	term: bigint;
	reported: boolean;
	rule:
		| {
				kind: "eligibility" | "latency" | "recovery";
				event: string;
				demand: string;
				path: string;
		  }
		| { kind: "capacity"; event: string; resource: string }
		| { kind: "budget"; scenario: number }
		| { kind: "availability" };
};
function unique(ids: string[]) {
	if (new Set(ids).size !== ids.length)
		throw new RangeError("duplicate routing identifier");
}
function parseResourceIndex(n: Network) {
	const resources = new Map(n.resources.map((r) => [r.id, r]));
	unique(n.resources.map((r) => r.id));
	unique(n.demands.map((d) => d.id));
	unique(n.events.map((e) => e.id));
	if (
		!n.events[0].required ||
		n.events[0].failed?.length ||
		n.events.reduce((sum, e) => sum + e.probabilityBps, 0) !== 10000
	)
		throw new RangeError(
			"expected a required baseline and normalized event probabilities",
		);
	const domains = new Set<string>();
	for (const r of n.resources)
		for (const domain of r.domains) domains.add(domain);
	for (const e of n.events)
		for (const domain of e.failed ?? [])
			if (!domains.has(domain)) throw new RangeError("unknown failure domain");
	function get(id: string) {
		const r = resources.get(id);
		if (!r) throw new RangeError("unknown resource");
		return r;
	}
	for (const d of n.demands) {
		unique(d.paths.map((path) => path.id));
		if (d.incumbent && !d.paths.some((path) => path.id === d.incumbent))
			throw new RangeError("unknown incumbent");
		if (d.writer && (!d.quorum || d.epoch === undefined))
			throw new RangeError("writer requires quorum and prior epoch");
		const members = new Set(d.paths[0].voters);
		for (const path of d.paths) {
			let at = d.source;
			for (const id of path.hops) {
				const r = get(id);
				if (r.from !== at) throw new RangeError("disconnected path");
				at = r.to;
			}
			const voters = path.voters ?? [];
			unique(voters);
			for (const id of voters) get(id);
			if (d.writer && (d.quorum ?? 0) * 2 <= voters.length)
				throw new RangeError("writer requires strict majority");
			if (
				d.writer &&
				(voters.length !== members.size ||
					voters.some((id) => !members.has(id)))
			)
				throw new RangeError("inconsistent writer membership");
		}
	}
	unique(n.demands.flatMap((d) => (d.writer ? [d.writer] : [])));
	return get;
}
function live(r: Resource, event: Event) {
	return r.healthy && !r.domains.some((x) => event.failed?.includes(x));
}
export function compile(input: Network) {
	const n = parseNetwork(input),
		get = parseResourceIndex(n);
	const p = new Program(),
		lit = (x: number | boolean | string) => p.literal(x);
	const checks = new Tape<Check>();
	let valid = lit(1);
	const requireRule = (rule: Check["rule"], term: bigint) => {
		checks.push({ rule, term, reported: false });
		valid = p.times(valid, term);
	};
	const reserve = new Map(n.resources.map((r) => [r.id, lit(0)]));
	const base = new Map<string, bigint>();
	const stale = n.resources
		.filter((r) => r.observedAt > n.now || n.now - r.observedAt > n.maxAge)
		.map((r) => r.id);
	const scenarios = n.events.map((event, index) => {
		const load = new Map(n.resources.map((r) => [r.id, lit(0)]));
		const served = event.required ? lit(1) : p.input(2);
		const moves: bigint[] = [];
		const allocations = n.demands.map((d) => {
			const pick = p.input(d.paths.length);
			if (!index) base.set(d.id, pick);
			const initial = base.get(d.id);
			if (initial === undefined) throw new Error("missing baseline");
			const moved = index
				? p.not(p.equal(initial, pick))
				: d.incumbent
					? p.not(
							p.equal(
								pick,
								lit(d.paths.findIndex((x) => x.id === d.incumbent)),
							),
						)
					: lit(0);
			moves.push(p.all([served, moved, lit(d.movementMicros ?? 0)]));
			return d.paths.map((path, i) => {
				const selected = p.all([served, p.equal(pick, lit(i))]);
				const hops = path.hops.map(get),
					voters = (path.voters ?? []).map(get);
				const allowed = (r: Resource) => n.regions.includes(r.region);
				const old = d.paths.find((x) => x.id === d.incumbent);
				const locked =
					(!index || d.writer) &&
					old &&
					old.hops.every((id) => live(get(id), event)) &&
					(d.lockedUntil ?? 0) > n.now;
				const votes = voters.filter((r) => live(r, event)).length;
				const eligible =
					hops.every((r) => allowed(r) && live(r, event)) &&
					voters.every(allowed) &&
					votes >= (d.quorum ?? 0) &&
					(!locked || path.id === d.incumbent) &&
					(!d.writer ||
						mayPromote(
							BigInt(votes),
							BigInt(voters.length),
							BigInt(path.epoch ?? 0),
							BigInt(d.epoch ?? 0),
							BigInt(path.lagMs ?? -1),
							BigInt(n.rpoMs),
							BigInt(n.now),
							BigInt(path.id === d.incumbent ? 0 : (d.lockedUntil ?? 0)),
							!old || old.hops.some((id) => !live(get(id), event)),
							path.fenced === true,
							hops.every((r) => live(r, event)),
						));
				requireRule(
					{ kind: "eligibility", event: event.id, demand: d.id, path: path.id },
					p.within(selected, lit(eligible)),
				);
				for (const group of [hops, voters])
					for (const r of group)
						reserve.set(r.id, p.peak(reserve.get(r.id) ?? lit(0), selected));
				for (const r of hops)
					load.set(
						r.id,
						p.plus(load.get(r.id) ?? lit(0), p.times(selected, lit(d.units))),
					);
				const recovery = p.plus(
					lit(event.detectionMs),
					p.sum(hops.map((r) => lit(r.recoveryMs))),
				);
				requireRule(
					{ kind: "recovery", event: event.id, demand: d.id, path: path.id },
					p.within(p.times(selected, recovery), lit(n.rtoMs)),
				);
				return {
					selected,
					demand: d.id,
					path: path.id,
					hops,
					deadline: d.maxLatencyMs,
					recovery,
				};
			});
		});
		const charges = n.resources.map((r) => {
			const units = load.get(r.id) ?? lit(0);
			requireRule(
				{ kind: "capacity", event: event.id, resource: r.id },
				p.within(
					p.times(units, lit(10000)),
					p.times(lit(r.capacity), lit(event.capacityBps ?? 10000)),
				),
			);
			return p.times(units, lit(r.unitMicros));
		});
		let delay = lit(0);
		for (const group of allocations)
			for (const a of group) {
				const pathDelay = p.sum(
					a.hops.map((r) =>
						p.plus(
							lit(r.latencyMs),
							p.times(load.get(r.id) ?? lit(0), lit(r.queueMsPerUnit ?? 0)),
						),
					),
				);
				const latency = p.all([
					pathDelay,
					a.selected,
					lit(event.latencyBps ?? 10000),
				]);
				requireRule(
					{ kind: "latency", event: event.id, demand: a.demand, path: a.path },
					p.within(latency, p.times(lit(a.deadline), lit(10000))),
				);
				delay = p.peak(delay, latency);
			}
		return {
			id: event.id,
			weight: lit(event.probabilityBps),
			served,
			allocations,
			delay,
			cash: p.plus(p.sum(charges), p.sum(moves)),
		};
	});
	const fixed = p.sum(
		n.resources.map((r) =>
			p.times(lit(r.fixedMicros), reserve.get(r.id) ?? lit(0)),
		),
	);
	const costs = scenarios.map((s) => p.plus(s.cash, fixed));
	for (const [scenario, cost] of costs.entries())
		requireRule(
			{ kind: "budget", scenario },
			p.within(cost, lit(n.budgetMicros)),
		);
	const risk = p.sum(scenarios.map((s) => p.times(s.weight, p.not(s.served))));
	requireRule(
		{ kind: "availability" },
		p.within(risk, lit(10000 - n.availabilityBps)),
	);
	const latency = scenarios.reduce((v, s) => p.peak(v, s.delay), lit(0));
	const cost = p.sum(
		scenarios.map((s) => p.times(s.weight, p.plus(s.cash, fixed))),
	);
	const scores = { cost, latency, risk };

	return {
		p,
		checks,
		valid,
		scores,
		scenarios,
		costs,
		stale,
		reserve,
		objective: n.objective,
		limit: n.limit,
	};
}
