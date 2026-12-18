import { parseCommercialRequest } from "./_generated/cue/data_models/parse.js";
import type {
	CommercialPlan,
	CommercialRequest,
	Decision,
} from "./_generated/cue/data_models/types.js";
import { minimize } from "./configuration-search.js";
import { compareDecimal as cmp } from "./decimal.js";
import { active } from "./funding.js";
import { journal } from "./journal.js";
import { observations } from "./measurement.js";
import type { amount } from "./rates.js";
import { assess, type ScenarioResult, signed, unitLess } from "./risk.js";

function distinct(keys: string[]) {
	if (new Set(keys).size !== keys.length)
		throw new RangeError("duplicate commercial identifier");
}

function validate(request: CommercialRequest) {
	distinct(request.scenarios.map((s) => s.id));
	distinct(request.plans.map((s) => s.id));
	distinct((request.measurements ?? []).map((m) => m.id));
	const grid = request.scenarios[0].frames;
	let mass = 0;
	for (const scenario of request.scenarios) {
		mass += scenario.probabilityBps;
		if (
			scenario.frames.length !== grid.length ||
			scenario.frames.some((f, i) => f.at !== grid[i]?.at)
		)
			throw new RangeError("scenarios require a common decision clock");
	}
	if (mass !== 10000)
		throw new RangeError("scenario probabilities must sum to 10000");
	if (
		request.budget === undefined &&
		(request.breachBps !== undefined || request.objective === "breach")
	)
		throw new RangeError("breach risk requires a budget");
	if (request.objective === "unit" && !request.outcome)
		throw new RangeError("unit objective requires an outcome measure");
	for (const plan of request.plans) {
		const seen = new Set<string>();
		for (const group of plan.decisions) {
			for (const rule of group.rules) {
				if (seen.has(rule.id))
					throw new RangeError("duplicate commercial identifier");
				seen.add(rule.id);
			}
		}
		distinct((plan.tariffs ?? []).map((t) => t.dimension));
		for (const group of plan.decisions) {
			for (const rule of group.rules) {
				active(rule, 0);
				if (
					(rule.cycleSeconds === undefined) !==
						(rule.activeSeconds === undefined) ||
					(rule.activeSeconds ?? 0) > (rule.cycleSeconds ?? 0)
				)
					throw new RangeError("invalid repeating window");
			}
		}
	}
}

function execute(
	book: ReturnType<typeof journal>,
	group: Decision,
	pick: (rules: number[], optional: boolean) => number,
	repeat: (width: number) => number,
) {
	if (group.mode === "all") {
		for (const rule of group.rules) {
			for (let i = 0; i < (rule.repeat ?? 1) && book.eligible(rule); i++) {
				if (!book.execute(rule)) return false;
			}
		}
		return true;
	}
	const index = pick(
		group.rules.flatMap((rule, i) => (book.eligible(rule) ? [i] : [])),
		group.mode === "optional",
	);
	if (index === -1) return true;
	if (index < 0) return false;
	const rule = group.rules[index];
	if (!rule || !book.eligible(rule)) return false;
	const count = rule.repeat === undefined ? 1 : 1 + repeat(rule.repeat);
	for (let i = 0; i < count; i++) {
		if (!book.eligible(rule) || !book.execute(rule)) return false;
	}
	return true;
}

function independent(plan: CommercialPlan, request: CommercialRequest) {
	if (
		request.scenarios.length !== 1 ||
		request.outcome ||
		plan.requirements?.length ||
		plan.closing?.length ||
		plan.decisions.length !== 1
	)
		return false;
	const group = plan.decisions[0];
	const external = (ref: string | undefined) =>
		ref === undefined ||
		ref === "at" ||
		ref.startsWith("meter:") ||
		/^[0-9]/.test(ref);
	return (
		group.mode === "one" &&
		group.rules.every(
			(rule) =>
				!rule.limit &&
				!rule.repeat &&
				(rule.conditions ?? []).every(
					(t) => external(t.left) && external(t.right),
				) &&
				(rule.postings ?? []).every(
					(p) =>
						p.kind === "charge" &&
						[
							p.exchange,
							p.value.quantity,
							p.value.price,
							p.value.per,
							p.value.minimum,
							p.value.maximum,
							p.value.deduct,
							p.value.baseline,
						].every(external),
				),
		)
	);
}

function prefixes(paths: ReturnType<typeof observations>[]) {
	const signals = new Map<string | null, Map<number, number>>();
	let nodeCount = 0;
	return paths.map((frames) => {
		let parent = 0;
		return frames.map((frame) => {
			let parents = signals.get(frame.signal);
			if (!parents) {
				parents = new Map();
				signals.set(frame.signal, parents);
			}
			const existing = parents.get(parent);
			if (existing === undefined) {
				nodeCount = nodeCount + 1;
				parents.set(parent, nodeCount);
				parent = nodeCount;
			} else {
				parent = existing;
			}
			return { ...frame, prefix: parent };
		});
	});
}

function simulate(
	request: CommercialRequest,
	plan: CommercialPlan,
	paths: ReturnType<typeof prefixes>,
	choose: (count: number) => number,
) {
	const decisions = new Map<string, number>();
	const separable = independent(plan, request);
	const outcomes: ScenarioResult[] = [];
	for (const [i, scenario] of request.scenarios.entries()) {
		const book = journal(plan, request.currency);

		const frames = paths[i];
		if (!frames) throw new RangeError("missing scenario");
		for (const frame of frames) {
			book.begin(frame.at, frame.measured);
			for (const [j, group] of plan.decisions.entries()) {
				const key = `${frame.prefix}/${j}`;
				const pick = (available: number[], optional: boolean) => {
					const known = decisions.get(key);
					if (known !== undefined) return known;
					if (separable) {
						let best = -2;
						let lowest: ReturnType<typeof amount> | undefined;
						for (const index of available) {
							const rule = group.rules[index];
							if (!rule) throw new RangeError("missing dispatch rule");
							const isolated = journal(plan, request.currency);
							isolated.begin(frame.at, frame.measured);
							if (!isolated.execute(rule)) continue;
							const cost = signed(isolated.finish().cash);
							if (!lowest || cmp(cost, lowest) < 0) {
								best = index;
								lowest = cost;
							}
						}
						return best;
					}
					const offset = optional ? 1 : 0;
					const width = available.length + offset;
					if (!width) return -2;
					const position = choose(width) - offset;
					const selected = position < 0 ? -1 : (available[position] ?? -2);
					decisions.set(key, selected);
					return selected;
				};
				const ok = execute(book, group, pick, (width) => {
					const slot = `${key}/quantity`;
					const result = decisions.get(slot) ?? choose(width);
					decisions.set(slot, result);
					return result;
				});
				if (!ok) return undefined;
			}
			if (!book.close()) return undefined;
		}
		if (!book.matches(plan.closing)) return undefined;
		outcomes.push({
			id: scenario.id,
			probabilityBps: scenario.probabilityBps,
			...book.finish(request.outcome),
		});
	}
	const result = assess(request, outcomes);
	return result && { ...result, plan: plan.id, outcomes };
}

type Candidate = NonNullable<ReturnType<typeof simulate>>;
function dominates(left: Candidate, right: Candidate) {
	const a = left.vector;
	const b = right.vector;
	return (
		cmp(a.expected, b.expected) <= 0 &&
		cmp(a.worst, b.worst) <= 0 &&
		cmp(a.tail, b.tail) <= 0 &&
		cmp(a.percentile, b.percentile) <= 0 &&
		cmp(a.breach, b.breach) <= 0 &&
		(right.risk.perOutcome === undefined ||
			(left.risk.perOutcome !== undefined && !unitLess(right, left)))
	);
}
function report({ plan, risk, outcomes }: Candidate) {
	return { plan, risk, outcomes };
}

export function optimizeCommercialPlan(input: CommercialRequest) {
	const request = parseCommercialRequest(input);
	validate(request);
	const paths = prefixes(
		request.scenarios.map((s) => observations(s, request.measurements ?? [])),
	);
	const comparisons = new Map<string, Candidate>();
	let frontier: Candidate[] = [];
	let visits = 0;
	const less = (a: Candidate, b: Candidate) =>
		request.objective === "unit" ? unitLess(a, b) : a.cost < b.cost;
	const result = minimize(
		request.limit,
		(choose) => {
			visits++;
			const plan = request.plans[choose(request.plans.length)];
			if (!plan) throw new RangeError("missing plan");
			const value = simulate(request, plan, paths, choose);
			if (!value) return undefined;
			const previous = comparisons.get(plan.id);
			if (!previous || less(value, previous)) comparisons.set(plan.id, value);
			if (!frontier.some((other) => dominates(other, value))) {
				frontier = frontier.filter((other) => !dominates(value, other));
				frontier.push(value);
			}
			return { cost: value.cost, value };
		},
		(a, b) => less(a.value, b.value),
	);
	if (result.status !== "optimal")
		return { status: result.status, visits } as const;
	return {
		status: result.status,
		visits,
		currency: request.currency,
		choice: report(result.value),
		comparisons: request.plans.map((plan) => {
			const best = comparisons.get(plan.id);
			return best
				? report(best)
				: { plan: plan.id, status: "infeasible" as const };
		}),
		frontier: frontier.map(report),
	} as const;
}
