import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { CueConstraintError } from "../dist/_generated/cue/cue.js";
import { compareDecimal } from "../dist/decimal.js";
import type {
	CommercialPlan,
	CommercialRequest,
	optimizeCommercialPlan,
} from "../dist/index.js";
import { journal } from "../dist/journal.js";
import { observations } from "../dist/measurement.js";
import { amount } from "../dist/rates.js";
import { assess, type ScenarioResult, signed } from "../dist/risk.js";
import { historyIndex } from "./history-index.mts";
import { problem } from "./terms.mts";

function collapsed(r: CommercialRequest, plan: CommercialPlan) {
	if (
		r.scenarios.length !== 1 ||
		r.outcome ||
		plan.requirements?.length ||
		plan.closing?.length ||
		plan.decisions.length !== 1
	)
		return false;
	const group = plan.decisions[0];
	if (group.mode !== "one") return false;
	const external = (ref?: string) =>
		ref === undefined || /^(at$|meter:|[0-9])/.test(ref);
	for (const rule of group.rules) {
		if (rule.limit || rule.repeat) return false;
		for (const test of rule.conditions ?? [])
			if (!external(test.left) || !external(test.right)) return false;
		for (const p of rule.postings ?? []) {
			const v = p.value;
			if (
				p.kind !== "charge" ||
				![
					p.exchange,
					v.quantity,
					v.price,
					v.per,
					v.minimum,
					v.maximum,
					v.deduct,
					v.baseline,
				].every(external)
			)
				return false;
		}
	}
	return true;
}

export function searchError(error: Error, r: CommercialRequest) {
	if (
		error.message === "invalid rounding multiple" ||
		error.message === "rounding requires a multiple"
	) {
		const badSources = new Set(
			(r.measurements ?? [])
				.filter((m) =>
					m.multiple === undefined
						? m.rounding !== undefined
						: amount(m.multiple).coefficient === 0n,
				)
				.map((m) => m.source),
		);
		if (
			r.scenarios.some((s) =>
				s.frames.some((f) =>
					f.samples?.some((sample) => badSources.has(sample.name)),
				),
			)
		)
			return false;
	}

	if (error instanceof CueConstraintError) return error.definition === "Amount";
	if (!(error instanceof RangeError)) return false;
	return (
		error.message === "unknown reference" ||
		error.message === "unknown value" ||
		[
			"empty grant window",
			"empty reference",
			"expected a named base tariff without adjustments",
			"negative metered usage",
			"baseline requires a tariff",
			"nonpositive denominator",
			"inverted valuation limits",
			"invalid posting direction, lifetime or currency exchange",
			"invalid nonnegative amount",
			"unit price needs an exact decimal representation",
			"expected positive rate basis and first band at zero",
			"package requires a single price",
			"bands must be strictly increasing",
			"rounding requires a multiple",
			"invalid rounding multiple",
			"commercial arithmetic precision exceeded",
		].includes(error.message)
	);
}

function replaySelection(r: CommercialRequest) {
	type Candidate = {
		numerator: bigint;
		weight: bigint;
		report: {
			plan: string;
			outcomes: ScenarioResult[];
			risk: NonNullable<ReturnType<typeof assess>>["risk"];
		};
	};
	const plans = new Map<string, Candidate>();
	let winner: Candidate | undefined;
	function earlier(best: Candidate | undefined, next: Candidate) {
		if (!best) return next;
		return next.numerator * best.weight < best.numerator * next.weight
			? next
			: best;
	}
	function record(plan: string, outcomes: ScenarioResult[]) {
		const score = assess(r, outcomes);
		if (!score) return;
		const item = {
			numerator: score.cost,
			weight: r.objective === "unit" ? score.units : 1n,
			report: { plan, outcomes, risk: score.risk },
		};
		plans.set(plan, earlier(plans.get(plan), item));
		winner = earlier(winner, item);
	}
	function confirm(report: ReturnType<typeof optimizeCommercialPlan>) {
		if (report.status === "incomplete") return;
		if (report.status !== "optimal") {
			strictEqual(winner, undefined);
			return;
		}
		deepStrictEqual(report.choice, winner?.report, "wrong first optimal visit");
		for (const [index, plan] of r.plans.entries()) {
			deepStrictEqual(
				report.comparisons[index],
				plans.get(plan.id)?.report ?? { plan: plan.id, status: "infeasible" },
				"wrong first optimal plan visit",
			);
		}
	}
	return { record, confirm };
}

export function replayVisits(r: CommercialRequest, error?: Error) {
	const extend = historyIndex();
	const frames = r.scenarios.map((s) => {
		let prefix = 0n;
		return observations(s, r.measurements ?? []).map((frame) => {
			prefix = extend(prefix, frame.signal);
			return { ...frame, prefix };
		});
	});
	const shortcut = r.plans.map((plan) => collapsed(r, plan));
	const selection = replaySelection(r);
	type Branch = {
		width: number;
		digit: number;
		parent?: Branch;
		next?: Branch;
	};
	const root: Branch = { width: 0, digit: 0 };
	let pending = 0n;
	let leaves = 1n;
	let cursor = root;
	function select(width: number) {
		ok(Number.isSafeInteger(width) && width > 0);
		const prior = cursor.next;
		if (prior) {
			strictEqual(prior.width, width, "unstable choice width");
			cursor = prior;
			return prior.digit;
		}
		const branch: Branch = { width, digit: 0, parent: cursor };
		cursor.next = branch;
		cursor = branch;
		pending += BigInt(width - 1);
		leaves += BigInt(width) - 1n;
		return 0;
	}
	function leaf() {
		const id = select(r.plans.length);
		const plan = r.plans[id];
		ok(plan);
		const outcomes: ScenarioResult[] = [];
		const decisions = new Map<string, number>();
		for (const [position, path] of frames.entries()) {
			const book = journal(plan, r.currency);
			for (const frame of path) {
				book.begin(frame.at, frame.measured);
				for (const [groupIndex, group] of plan.decisions.entries()) {
					if (group.mode === "all") {
						for (const rule of group.rules) {
							for (let left = rule.repeat ?? 1; left > 0; left--) {
								if (!book.eligible(rule)) break;
								if (!book.execute(rule)) return;
							}
						}
						continue;
					}
					const key = `${frame.prefix}:${groupIndex}`;
					const options: number[] = [];
					for (const [i, rule] of group.rules.entries())
						if (book.eligible(rule)) options.push(i);
					if (shortcut[id]) {
						let winner: number | undefined;
						let minimum: ReturnType<typeof signed> | undefined;
						for (const candidate of options) {
							const rule = group.rules[candidate];
							ok(rule);
							const probe = journal(plan, r.currency);
							probe.begin(frame.at, frame.measured);
							if (!probe.execute(rule)) continue;
							const price = signed(probe.finish().cash);
							if (!minimum || compareDecimal(price, minimum) < 0) {
								minimum = price;
								winner = candidate;
							}
						}
						if (winner === undefined) return;
						decisions.set(key, winner);
					}
					let index = decisions.get(key);
					if (index === undefined) {
						const optional = group.mode === "optional";
						const width = optional ? options.length + 1 : options.length;
						if (!width) return;
						const digit = select(width);
						index = optional
							? digit === 0
								? -1
								: options[digit - 1]
							: options[digit];
						ok(index !== undefined);
						decisions.set(key, index);
					}
					if (index === -1) continue;
					if (!options.includes(index)) return;
					const rule = group.rules[index];
					ok(rule);
					let quantity = 1;
					if (rule.repeat !== undefined) {
						const slot = `${key}/quantity`;
						quantity = decisions.get(slot) ?? select(rule.repeat) + 1;
						decisions.set(slot, quantity);
					}
					for (let i = 0; i < quantity; i++)
						if (!book.eligible(rule) || !book.execute(rule)) return;
				}
				if (!book.close()) return;
			}
			if (!book.matches(plan.closing)) return;
			const market = r.scenarios[position];
			ok(market);
			outcomes.push({
				id: market.id,
				probabilityBps: market.probabilityBps,
				...book.finish(r.outcome),
			});
		}
		selection.record(plan.id, outcomes);
	}
	let visits = 0;
	for (;;) {
		cursor = root;
		try {
			leaf();
		} catch (cause) {
			if (!error || !(cause instanceof Error) || !searchError(cause, r))
				throw cause;
			strictEqual(cursor.next, undefined);
			strictEqual(cause.constructor, error.constructor);
			strictEqual(cause.message, error.message);
			if (cause instanceof RangeError) strictEqual(cause.cause, error.cause);
			if (
				cause instanceof CueConstraintError &&
				error instanceof CueConstraintError
			)
				deepStrictEqual(cause.violations, error.violations);
			const proof = problem();
			proof.check(
				"first failed search visit",
				`(not (and (<= 1 ${visits + 1} ${r.limit}) (= (+ ${visits + 1} ${pending}) ${leaves})))`,
				"unsat",
			);
			return { visits: visits + 1, checks: proof.prove() };
		}
		strictEqual(cursor.next, undefined);
		visits++;
		if (pending === 0n || visits === r.limit) break;
		let next: Branch = cursor;
		while (next.parent && next.digit + 1 === next.width) next = next.parent;
		ok(next.parent);
		delete next.next;
		next.digit++;
		pending--;
	}
	if (error)
		throw new Error(
			"reported failure was not reached before search termination",
		);
	return { visits, checks: 0, pending, leaves, selection };
}
export function verifyVisits(
	r: CommercialRequest,
	report: ReturnType<typeof optimizeCommercialPlan>,
) {
	const { visits, pending, leaves, selection } = replayVisits(r);
	ok(pending !== undefined && leaves !== undefined);
	const incomplete = pending > 0n;
	strictEqual(report.visits, visits, "wrong number of evaluated policies");
	strictEqual(
		report.status === "incomplete",
		incomplete,
		"wrong search completion status",
	);
	if (report.status !== "optimal")
		deepStrictEqual(Object.keys(report).sort(), ["status", "visits"]);
	const p = problem();
	const unseen = p.fresh("Int");
	p.requireTerm(`(and (>= ${unseen} 0) (=> (= ${pending} 0) (= ${unseen} 0)))`);
	const total = `(+ ${leaves} ${unseen})`;
	p.check(
		"traversal accounting",
		`(or (distinct (+ ${report.visits} ${pending}) ${leaves})
 (distinct ${report.visits} (ite (< ${total} ${r.limit}) ${total} ${r.limit}))
 (distinct ${report.status === "incomplete"} (> ${total} ${r.limit})))`,
		"unsat",
	);
	return { checks: p.prove(), confirm: selection.confirm };
}
