import {
	formatDecimal,
	searchConfigurations,
} from "@hobo/economics-calculator";
import type { Network } from "./_generated/cue/data_models/types.js";
import { type Check, compile } from "./compile.js";
import { evaluate } from "./program.js";
import { appendDigit, dominates, outcome } from "./search.js";

import { Tape } from "./tape.js";

type Model = ReturnType<typeof compile>;
export function project(
	model: Model,
	choices: { slot: string; digit: number }[],
) {
	const read = evaluate(model.p.code, choices);
	const scaled = (key: bigint) =>
		formatDecimal({ coefficient: read(key), scale: 4 })
			.replace(/0+$/, "")
			.replace(/\.$/, "");
	return {
		choices,
		expectedMicros: scaled(model.scores.cost),
		worstLatencyMs: scaled(model.scores.latency),
		unavailableBps: Number(read(model.scores.risk)),
		reserved: Array.from(model.reserve)
			.filter(([, key]) => read(key) > 0n)
			.map(([id]) => id),
		scenarios: model.scenarios.map((s, i) => ({
			event: s.id,
			served: read(s.served) === 1n,
			latencyMs: scaled(s.delay),
			cashMicros: String(read(model.costs[i] ?? -1n)),
			routes: s.allocations.flatMap((group) =>
				group
					.filter((a) => read(a.selected) === 1n)
					.map((a) => ({
						demand: a.demand,
						path: a.path,
						recoveryMs: Number(read(a.recovery)),
					})),
			),
		})),
	};
}

type Candidate = {
	choices: { slot: string; digit: number }[];
	score: bigint;
	values: [bigint, bigint, bigint];
};
function covers(x: Candidate, y: Candidate) {
	return dominates(...x.values, ...y.values);
}
export function route(network: Network) {
	const m = compile(network);
	if (m.stale.length) return { status: "unknown", stale: m.stale } as const;
	const frontier: Candidate[] = [];
	const rejected = new Tape<Check["rule"]>();
	let visits = 0n;
	let size = 1n;
	for (const width of m.p.widths)
		if (size <= BigInt(m.limit)) size *= BigInt(width);
	const result = searchConfigurations(m.limit, (choose) => {
		let rank = 0n;
		const choices: Candidate["choices"] = [];
		let slot = 0n;
		for (const width of m.p.widths) {
			const digit = choose(width);
			rank = appendDigit(rank, BigInt(width), BigInt(digit));
			if (digit > 0) choices.push({ slot: String(slot), digit });
			slot++;
		}
		if (rank !== visits++) throw new Error("nonconsecutive search");
		const read = evaluate(m.p.code, choices);
		if (!read(m.valid)) {
			for (const check of m.checks)
				if (!read(check.term) && !check.reported) {
					check.reported = true;
					rejected.push(check.rule);
				}
			return undefined;
		}
		const candidate: Candidate = {
			score: read(m.scores[m.objective]),
			choices,
			values: [
				read(m.scores.cost),
				read(m.scores.latency),
				read(m.scores.risk),
			],
		};
		if (!frontier.some((f) => covers(f, candidate))) {
			for (let i = frontier.length - 1; i >= 0; i--) {
				const other = frontier[i];
				if (other && covers(candidate, other)) frontier.splice(i, 1);
			}
			frontier.push(candidate);
		}
		return { cost: candidate.score, value: candidate };
	});
	const best = frontier.reduce<Candidate | undefined>(
		(prior, v) => (!prior || v.score < prior.score ? v : prior),
		undefined,
	);
	const verdict = outcome(visits, size, !!best);
	if (
		visits !== (size < BigInt(m.limit) ? size : BigInt(m.limit)) ||
		(result.status === "incomplete") !== verdict < 2n
	)
		throw new Error("inconsistent solver coverage");
	if (!best)
		return {
			status: verdict === 2n ? "infeasible" : "unknown",
			rejected: rejected.receipt(),
		} as const;
	return {
		status: verdict === 3n ? "optimal" : "feasible",
		plan: project(m, best.choices),
		frontier: frontier.map((c) => project(m, c.choices)),
	} as const;
}
