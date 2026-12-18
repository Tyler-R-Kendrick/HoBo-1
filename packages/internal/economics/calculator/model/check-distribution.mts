import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { bind, parse } from "./bind.mts";
import { normalizationConstant } from "./check-decimal.mts";
import {
	adjustmentTerm,
	ledgerKernel,
	postingKernel,
} from "./check-interpreter.mts";
import { kernelTerms } from "./check-kernel.mts";
import { firstFailure } from "./commercial-admission.mts";
import { precisionPredicate, removeBlock } from "./precision.mts";
import {
	atRank,
	chosenIteration,
	debitDifference,
	debitRemainder,
	debitShortfall,
	framePeak,
	rankBit,
	requiresEligibility,
	reverses,
	signedFlow,
	valuationTerms,
	withinRank,
} from "./scenario.mts";
import {
	all,
	any,
	arithmetic,
	choose,
	equal,
	implies,
	precedes,
	sum,
} from "./terms.mts";
import { traversal } from "./traversal.mts";
import {
	tailInterval,
	tailPortion,
	tailThreshold,
	tailTotal,
} from "./verify-commercial.mts";

const read = (file: string) =>
	readFileSync(new URL(file, import.meta.url), "utf8");
const holes = new Map<string, ts.Node>();
bind(
	parse(`import { addDecimal as add, compareDecimal as cmp, divideDecimal, formatDecimal as fmt, decimalFromBigInt as integer, multiplyDecimal as mul, parseDecimal, DECIMAL_ZERO as zero, } from "./decimal.js";
import { ratioLess, tailShare } from "./kernel.js";
import { amount } from "./rates.js";
export function signed(text) {
    const result = parseDecimal(text);
    if (!result)
        throw new RangeError("invalid scenario cost");
    return result;
}
function quotient(value, divisor) {
    const result = divideDecimal(value, divisor);
    if (!result)
        throw new RangeError("undefined risk ratio");
    return result;
}
function weight(value, bps) {
    return mul(value, integer(BigInt(bps)));
}
export function assess(request, outcomes) {
    const costs = outcomes
        .map((o) => ({ ...o, cost: signed(o.cash) }))
        .sort((a, b) => $order);
    const worst = costs[$lookup_worst]?.cost;
    if (!worst)
        throw new RangeError("empty distribution");
    const mass = $mass;
    let breach = 0;
    let expected = zero;
    let units = zero;
    let tail = zero;
    let percentile = worst;
    let cumulative = 0;
    const budget = request.budget === undefined ? undefined : amount(request.budget);
    for (const outcome of costs) {
        const p = outcome.probabilityBps;
        if (budget && $breach)
            breach += p;
        expected = $mean;
        units = $unit;
        if ($percentile)
            percentile = outcome.cost;
        tail = add(tail, weight(outcome.cost, Number(tailShare(BigInt(p), BigInt(cumulative), BigInt(mass)))));
        cumulative += p;
    }
    if ($accept)
        return undefined;
    if ($noUnits)
        return undefined;
    const unit = $ratioMissing ? undefined : quotient(expected, units);
    const vector = {
        expected,
        worst,
        tail,
        percentile,
        breach: integer(BigInt(breach)),
        unit: expected,
    };
    const score = vector[request.objective];
    return {
        vector,
        cost: scaled(score),
        units: scaled(units),
        risk: {
            expected: fmt(mul(expected, amount("0.0001"))),
            worst: fmt(worst),
            percentile: fmt(percentile),
            tail: fmt(quotient(tail, integer(BigInt(mass)))),
            breachBps: breach,
            perOutcome: unit && fmt(unit),
        },
    };
}
function scaled(value) {
    if ($rejectScale)
        throw new RangeError("commercial score precision exceeded");
    return value.coefficient * 10n ** BigInt($precision);
}
export function unitLess(a, b) {
    if ($compareFails)
        throw new RangeError("unit comparison requires positive outcomes");
    return ratioLess(scaled(a.vector.expected), a.units, scaled(b.vector.expected), b.units);
}
`),
	parse(read("../dist/risk.js")),
	holes,
);
bind(
	parse(`import { addDecimal as add, compareDecimal as cmp, decimalFromBigInt, maxDecimal, multiplyDecimal as mul, roundDecimalToMultiple, DECIMAL_ZERO as zero, } from "./decimal.js";
import { recent } from "./kernel.js";
import { amount } from "./rates.js";
const COEFFICIENT_LIMIT = 10n ** $digits;
export function bounded(value) {
    if ($overflow)
        throw new RangeError("commercial arithmetic precision exceeded");
    return value;
}
export function quantize(value, spec) {
    if ($plain) {
        if ($orphan)
            throw new RangeError("rounding requires a multiple");
        return bounded(value);
    }
    const result = roundDecimalToMultiple(value, amount(spec.multiple), spec.rounding ?? "ceil");
    if ($absent)
        throw new RangeError("invalid rounding multiple");
    return bounded(result);
}
function* ordered(runs, lo, hi) {
    if (lo === hi)
        return;
    if (hi - lo === 1) {
        yield* runs[lo] ?? [];
        return;
    }
    const mid = Math.floor((lo + hi) / 2);
    const left = ordered(runs, lo, mid);
    const right = ordered(runs, mid, hi);
    let a = left.next();
    let b = right.next();
    while (!a.done || !b.done) {
        if ($pick) {
            if (a.done)
                break;
            yield a.value;
            a = left.next();
        }
        else {
            yield b.value;
            b = right.next();
        }
    }
}
function percentile(runs, index) {
    for (const run of runs)
        run.sort(cmp);
    for (const value of ordered(runs, 0, runs.length)) {
        if (index === 0n)
            return value;
        index--;
    }
    return undefined;
}
function measure(spec, batches) {
    const p = spec.percentileBps;
    if ($shape)
        throw new RangeError("percentile requires a rank and only applies to percentile meters");
    let size = 0n;
    const values = batches.map(({ samples }) => {
        size += BigInt(samples.length);
        return samples.map((s) => quantize($aggregate, spec));
    });
    switch (spec.aggregation) {
        case "count":
            return decimalFromBigInt(size);
        case "unique": {
            const keys = new Set();
            let count = 0n;
            for (const { samples } of batches) {
                for (const s of samples) {
                    if ($missingKey)
                        throw new RangeError("missing identity for unique meter");
                    if (!keys.has(s.key)) {
                        keys.add(s.key);
                        count++;
                    }
                }
            }
            return decimalFromBigInt(count);
        }
        case "peak":
            return values.reduce((acc, run) => run.reduce(maxDecimal, acc), zero);
        case "sum":
            return values.reduce((acc, run) => run.reduce(add, acc), zero);
        case "latest": {
            const result = values.at(-1)?.at($latest);
            if ($noLatest)
                throw new RangeError("missing market observation", {cause:spec.source,});
            return result;
        }
        case "percentile": {
            const result = percentile(values, $rank);
            if ($noPercentile)
                throw new RangeError("empty percentile sample");
            return result;
        }
    }
}
export function observations(scenario, meters) {
    const history = new Map();
    let last = -1;
    return scenario.frames.map((frame) => {
        if ($clock)
            throw new RangeError("frames must be strictly chronological");
        last = frame.at;
        for (const sample of frame.samples ?? []) {
            const observations = history.get(sample.name) ?? [];
            let batch = observations.at(-1);
            if ($freshBatch) {
                batch = { at: frame.at, samples: [] };
                observations.push(batch);
            }
            batch.samples.push(sample);
            history.set(sample.name, observations);
        }
        const measured = new Map();
        for (const meter of meters) {
            const span = BigInt(meter.seconds ?? 1);
            const events = history.get(meter.source) ?? [];
            let start = events.length;
            while (start > 0) {
                const event = events[$probe];
                if (!event || !recent(BigInt(event.at), BigInt(frame.at), span))
                    break;
                start--;
            }
            measured.set(meter.id, measure(meter, events.slice(start)));
        }
        return { at: frame.at, signal: frame.signal ?? null, measured };
    });
}
`),
	parse(read("../dist/measurement.js")),
	holes,
);
bind(
	parse(`import { parseCommercialRequest } from "./_generated/cue/data_models/parse.js";
import { minimize } from "./configuration-search.js";
import { compareDecimal as cmp } from "./decimal.js";
import { active } from "./funding.js";
import { journal } from "./journal.js";
import { observations } from "./measurement.js";
import { assess, signed, unitLess } from "./risk.js";
function distinct(keys) {
    if ($distinctKeys)
        throw new RangeError("duplicate commercial identifier");
}
function validate(request) {
    distinct(request.scenarios.map((s) => s.id));
    distinct(request.plans.map((s) => s.id));
    distinct((request.measurements ?? []).map((m) => m.id));
    const grid = request.scenarios[0].frames;
    let mass = 0;
    for (const scenario of request.scenarios) {
        mass += scenario.probabilityBps;
        if ($width ||
            scenario.frames.some((f, i) => $differentTime))
            throw new RangeError("scenarios require a common decision clock");
    }
    if ($badMass)
        throw new RangeError("scenario probabilities must sum to 10000");
    if ($riskGuard)
        throw new RangeError("breach risk requires a budget");
    if ($outcomeGuard)
        throw new RangeError("unit objective requires an outcome measure");
    for (const plan of request.plans) {
        const seen = new Set();
        for (const group of plan.decisions) {
            for (const rule of group.rules) {
                if ($duplicateRule)
                    throw new RangeError("duplicate commercial identifier");
                seen.add(rule.id);
            }
        }
        distinct((plan.tariffs ?? []).map((t) => t.dimension));
        for (const group of plan.decisions) {
            for (const rule of group.rules) {
                active(rule, 0);
                if ($badWindow)
                    throw new RangeError("invalid repeating window");
            }
        }
    }
}
function execute(book, group, pick, repeat) {
    if ($allMode) {
        for (const rule of group.rules) {
            for (let i = 0; $allGuard; i++) {
                if ($allFailure)
                    return false;
            }
        }
        return true;
    }
    const index = pick(group.rules.flatMap((rule, i) => ($include ? [i] : [])), $optionalMode);
    if ($skip)
        return true;
    if ($missing)
        return false;
    const rule = group.rules[index];
    if ($invalid)
        return false;
    const count = rule.repeat === undefined ? 1 : $repeat;
    for (let i = 0; $selectedGuard; i++) {
        if ($selectedFailure)
            return false;
    }
    return true;
}
function independent(plan, request) {
    if (request.scenarios.length !== 1 ||
        request.outcome ||
        plan.requirements?.length ||
        plan.closing?.length ||
        plan.decisions.length !== 1)
        return false;
    const group = plan.decisions[0];
    const external = (ref) => ref === undefined ||
        ref === "at" ||
        ref.startsWith("meter:") ||
        /^[0-9]/.test(ref);
    return (group.mode === "one" &&
        group.rules.every((rule) => !rule.limit &&
            !rule.repeat &&
            (rule.conditions ?? []).every((t) => external(t.left) && external(t.right)) &&
            (rule.postings ?? []).every((p) => p.kind === "charge" &&
                [
                    p.exchange,
                    p.value.quantity,
                    p.value.price,
                    p.value.per,
                    p.value.minimum,
                    p.value.maximum,
                    p.value.deduct,
                    p.value.baseline,
                ].every(external))));
}
function prefixes(paths) {
    const signals = new Map();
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
    nodeCount = $prefix;
    parents.set(parent, nodeCount);
    parent = nodeCount;
} else {
    parent = existing;
}
return { ...frame, prefix: parent };
        });
    });
}
function simulate(request, plan, paths, choose) {
    const decisions = new Map();
    const separable = independent(plan, request);
    const outcomes = [];
    for (const [i, scenario] of request.scenarios.entries()) {
        const book = journal(plan, request.currency);
        const frames = paths[$lookup_path];
        if (!frames)
            throw new RangeError("missing scenario");
        for (const frame of frames) {
            book.begin(frame.at, frame.measured);
            for (const [j, group] of plan.decisions.entries()) {
                const key = \`\${frame.prefix}/\${j}\`;
                const pick = (available, optional) => {
                    const known = decisions.get(key);
                    if (known !== undefined)
                        return known;
                    if (separable) {
                        let best = -2;
                        let lowest;
                        for (const index of available) {
                            const rule = group.rules[$lookup_dispatch];
                            if (!rule)
                                throw new RangeError("missing dispatch rule");
                            const isolated = journal(plan, request.currency);
                            isolated.begin(frame.at, frame.measured);
                            if (!isolated.execute(rule))
                                continue;
                            const cost = signed(isolated.finish().cash);
                            if (!lowest || $less) {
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
                    const slot = \`\${key}/quantity\`;
                    const result = decisions.get(slot) ?? choose(width);
                    decisions.set(slot, result);
                    return result;
                });
                if ($abort)
                    return undefined;
            }
            if ($close)
                return undefined;
        }
        if ($end)
            return undefined;
        outcomes.push({
            id: scenario.id,
            probabilityBps: scenario.probabilityBps,
            ...book.finish(request.outcome),
        });
    }
    const result = assess(request, outcomes);
    return result && { ...result, plan: plan.id, outcomes };
}
function dominates(left, right) {
    const a = left.vector;
    const b = right.vector;
    return ($expected &&
        $worst &&
        $tail &&
        $risk &&
        $chance &&
        ($rightMissing ||
            ($leftPresent && !unitLess(right, left))));
}
function report({ plan, risk, outcomes }) {
    return { plan, risk, outcomes };
}
export function optimizeCommercialPlan(input) {
    const request = parseCommercialRequest(input);
    validate(request);
    const paths = prefixes(request.scenarios.map((s) => observations(s, request.measurements ?? [])));
    const comparisons = new Map();
    let frontier = [];
    let visits = 0;
    const less = (a, b) => $byUnit ? unitLess(a, b) : $byCost;
    const result = minimize(request.limit, (choose) => {
        visits++;
        const plan = request.plans[$lookup_plan];
        if (!plan)
            throw new RangeError("missing plan");
        const value = simulate(request, plan, paths, choose);
        if (!value)
            return undefined;
        const previous = comparisons.get(plan.id);
        if (!previous || less(value, previous))
            comparisons.set(plan.id, value);
        if (!frontier.some((other) => dominates(other, value))) {
            frontier = frontier.filter((other) => !dominates(value, other));
            frontier.push(value);
        }
        return { cost: value.cost, value };
    }, (a, b) => less(a.value, b.value));
    if (result.status !== "optimal")
        return { status: result.status, visits };
    return {
        status: result.status,
        visits,
        currency: request.currency,
        choice: report(result.value),
        comparisons: request.plans.map((plan) => {
            const best = comparisons.get(plan.id);
            return best
                ? report(best)
                : { plan: plan.id, status: "infeasible" };
        }),
        frontier: frontier.map(report),
    };
}
`),
	parse(read("../dist/commercial.js")),
	holes,
);
const atoms = new Map(
	Object.entries({
		"b.cost": "y",
		"a.cost": "x",
		"request.confidenceBps ?? 9500": "confidence",
		"amount(outcome.exposure)": "exposure",
		budget: "budget",
		expected: "mean",
		"outcome.cost": "x",
		p: "prob",
		units: "units",
		"amount(outcome.units)": "value",
		cumulative: "prefix",
		mass: "mass",
		breach: "violations",
		"request.breachBps ?? 0": "bound",
		"value.scale": "scale",
		"amount(s.value)": "value",
		'amount(s.multiplier ?? "1")': "factor",
		"p ?? 0": "rank",
		size: "size",
		"BigInt(p ?? 0)": "rank",
		"frame.at": "stamp",
		last: "previous",
		start: "cursor",
		nodeCount: "nodes",
		"repeat(rule.repeat)": "digit",
		cost: "x",
		lowest: "y",
	}),
);
for (const field of ["expected", "worst", "tail", "percentile", "breach"]) {
	atoms.set(`a.${field}`, `x${field}`);
	atoms.set(`b.${field}`, `y${field}`);
}
const operators = new Map(
	Object.entries({
		cmp: "compare",
		add: "+",
		weight: "*",
		mul: "*",
		"-": "-",
		"+": "+",
		"<": "<",
		"<=": "<=",
		">": ">",
		"*": "*",
		"/": "div",
	}),
);
function emit(n: ts.Node): string {
	const key = n.getText(),
		atom = atoms.get(key);
	if (atom) return atom;
	if (
		ts.isPrefixUnaryExpression(n) &&
		n.operator === ts.SyntaxKind.ExclamationToken
	)
		return `(not ${emit(n.operand)})`;
	if (ts.isBigIntLiteral(n) && /^\d+n$/.test(key)) return key.slice(0, -1);
	if (ts.isNumericLiteral(n) && /^\d+$/.test(key)) return key;
	if (ts.isParenthesizedExpression(n)) return emit(n.expression);
	if (ts.isBinaryExpression(n)) {
		const op = operators.get(n.operatorToken.getText());
		ok(op, key);
		return `(${op} ${emit(n.left)} ${emit(n.right)})`;
	}
	ok(ts.isCallExpression(n), key);
	ok(n.arguments.length === 2);
	const op = operators.get(n.expression.getText());
	ok(op, key);
	return `(${op} ${n.arguments.map(emit).join(" ")})`;
}
const specs = new Map(
	Object.entries({
		order: "(ite (< x y) 1 (ite (> x y) (- 1) 0))",
		mass: "(- 10000 confidence)",
		breach: "(> exposure budget)",
		mean: "(+ (* prob x) mean)",
		unit: "(+ (* value prob) units)",
		percentile: "(>= mass prefix)",
		accept: "(< bound violations)",
		precision: "(- 512 scale)",
		aggregate: "(* factor value)",
		clock: "(>= previous stamp)",
		probe: "(- cursor 1)",
		prefix: "(+ nodes 1)",
		repeat: "(+ digit 1)",
		less: "(< x y)",
		expected: "(<= x y)",
		worst: "(<= x y)",
		tail: "(<= x y)",
		risk: "(<= x y)",
		chance: "(<= x y)",
	}),
);
const accesses = new Map<string, ts.Node>();
function takeLookups(terms: Map<string, ts.Node>) {
	for (const [id, node] of terms)
		if (id.startsWith("$lookup_")) {
			accesses.set(id, node);
			terms.delete(id);
		}
}
takeLookups(holes);
const exitGuards = new Map<string, ts.Node>();
for (const key of ["$abort", "$close", "$end"]) {
	const node = holes.get(key);
	ok(node, key);
	exitGuards.set(key, node);
	holes.delete(key);
}
const cheaper = holes.get("$less");
ok(cheaper);
const probe = holes.get("$probe");
ok(probe);
const compiled = new Map<string, string>();
const fresh = holes.get("$prefix");
ok(fresh);
const predicates: string[] = [];
const lines = [read("PolicyPrefix.smt2")];
for (const [id, field] of Object.entries({
	expected: "expected",
	worst: "worst",
	tail: "tail",
	risk: "percentile",
	chance: "breach",
})) {
	lines.push(`(declare-const x${field} Real)(declare-const y${field} Real)`);
	const node = holes.get(`$${id}`);
	ok(node);
	predicates.push(
		emit(node)
			.replaceAll(`x${field}`, `(${field} s)`)
			.replaceAll(`y${field}`, `(${field} t)`),
	);
	specs.set(id, `(<= x${field} y${field})`);
}
for (const [id, spec] of specs) {
	const n = holes.get(`$${id}`);
	ok(n, id);
	holes.delete(`$${id}`);
	const term = emit(n);
	compiled.set(id, term);
	const bool = [
		"breach",
		"percentile",
		"accept",
		"clock",
		"less",
		"expected",
		"worst",
		"tail",
		"risk",
		"chance",
	].includes(id);
	lines.push(`(push)(assert (distinct ${term} ${spec}))(check-sat)(pop)
(push)(assert (distinct (${bool ? "not" : "+ 1"} ${term}) ${spec}))(check-sat)(pop)`);
}
for (const [key, value] of Object.entries({
	"group.mode": "mode",
	'"all"': "2",
	'"optional"': "1",
	"book.execute(rule)": "posted",
	"book.eligible(rule)": "eligible",
	i: "i",
	index: "index",
	count: "count",
	rule: "present",
	"rule.repeat ?? 1": "width",
	"-1": "(- 1)",
}))
	atoms.set(key, value);
for (const [key, value] of Object.entries({
	"===": "=",
	"&&": "and",
	"||": "or",
}))
	operators.set(key, value);
let decision = read("Decision.smt2");
for (const [key, spec] of Object.entries({
	allMode: "(= mode 2)",
	optionalMode: "(= mode 1)",
	allGuard: "(and (< i width) eligible)",
	selectedGuard: "(< i count)",
	allFailure: "(not posted)",
	selectedFailure: "(or (not eligible) (not posted))",
	skip: "(= index (- 1))",
	missing: "(< index 0)",
	invalid: "(or (not present) (not eligible))",
	include: "eligible",
	repeat: "(+ 1 digit)",
})) {
	const guard = holes.get(`$${key}`);
	const term = guard ? emit(guard) : compiled.get(key);
	ok(term, key);
	strictEqual(term, spec, key);
	decision = decision.replaceAll(`@${key}`, term);
	if (key !== "repeat") holes.delete(`$${key}`);
}
for (const [name, term] of Object.entries({
	"new Set(keys).size": "seen",
	"keys.length": "size",
	"scenario.frames.length": "frames",
	"grid.length": "width",
	"f.at": "actual",
	"grid[i]?.at": "required",
	"request.budget === undefined": "(not hasBudget)",
	"request.breachBps !== undefined": "boundedRisk",
	'request.objective === "breach"': "breach",
	'request.objective === "unit"': "unit",
	"!request.outcome": "(not outcome)",
	"rule.cycleSeconds === undefined": "(not cycle)",
	"rule.activeSeconds === undefined": "(not duration)",
	"rule.activeSeconds ?? 0": "active",
	"rule.cycleSeconds ?? 0": "length",
}))
	atoms.set(name, term);
operators.set("!==", "distinct");
const runtimeWindow = holes.get("$badWindow");
const clockSize = holes.get("$width"),
	clockTest = holes.get("$differentTime");
ok(clockSize && clockTest);
const clockWidth = emit(clockSize),
	clockChange = emit(clockTest);
const admission = read("CommercialAdmission.smt2").replace(
	/@(\w+)/g,
	(_, name: string) => {
		const key = `$${name}`;
		const node = holes.get(key);
		ok(node, key);
		holes.delete(key);
		return emit(node);
	},
);
const duplicateRule = holes.get("$duplicateRule");
ok(duplicateRule);
holes.delete("$duplicateRule");
const batchGuard = holes.get("$freshBatch");
ok(batchGuard);
holes.delete("$freshBatch");
strictEqual(batchGuard.getText(), "!batch || batch.at !== frame.at");
const pick = holes.get("$pick");
ok(pick);
holes.delete("$pick");
const mergeAtoms = new Map([
	["a.done", "(= left 0)"],
	["b.done", "(= right 0)"],
	["cmp(a.value, b.value)", "(ite (< a b) (- 1) (ite (> a b) 1 0))"],
	["0", "0"],
]);
function mergeTerm(n: ts.Node): string {
	const atom = mergeAtoms.get(n.getText());
	if (atom) return atom;
	if (ts.isParenthesizedExpression(n)) return mergeTerm(n.expression);
	if (
		ts.isPrefixUnaryExpression(n) &&
		n.operator === ts.SyntaxKind.ExclamationToken
	)
		return `(not ${mergeTerm(n.operand)})`;
	ok(ts.isBinaryExpression(n));
	const op = new Map([
		["||", "or"],
		["&&", "and"],
		["<=", "<="],
	]).get(n.operatorToken.getText());
	ok(op);
	return `(${op} ${mergeTerm(n.left)} ${mergeTerm(n.right)})`;
}
const runs = read("MeterRuns.smt2").replace("@pick", mergeTerm(pick));
const latest = holes.get("$latest");
ok(latest);
holes.delete("$latest");
const index = holes.get("$rank");
ok(index);
const byUnit = holes.get("$byUnit"),
	byCost = holes.get("$byCost");
ok(byUnit && byCost);
holes.delete("$byUnit");
holes.delete("$byCost");
const digits = holes.get("$digits"),
	overflow = holes.get("$overflow");
ok(digits && overflow && /^[0-9]{1,4}n$/.test(digits.getText()));
holes.delete("$digits");
holes.delete("$overflow");
atoms.set("value.coefficient", "x");
atoms.set("value.scale", "scale");
atoms.set("-COEFFICIENT_LIMIT", "(- limit)");
atoms.set("COEFFICIENT_LIMIT", "limit");
operators.set(">=", ">=");
const bound = 10n ** BigInt(digits.getText().slice(0, -1));
const precisionCheck = read("SignedPrecision.smt2")
	.replace("@guard", emit(overflow))
	.replace("@modulus", normalizationConstant("modulus"))
	.replace("@divisor", normalizationConstant("divisor"))
	.replace("@step", normalizationConstant("step"))
	.replace("@limit", String(bound))
	.replaceAll("@expected", `1${"0".repeat(1024)}`);
const rounding = parse(read("../dist/decimal.js")).statements.filter(
	(n) =>
		ts.isFunctionDeclaration(n) && n.name?.text === "roundDecimalToMultiple",
);
strictEqual(rounding.length, 1);
const first = rounding[0],
	pattern =
		parse(`export function roundDecimalToMultiple(value, multiple, mode) {
    if ($invalid) return undefined;
    const numerator = value.coefficient * powerOfTen(multiple.scale);
    const denominator = multiple.coefficient * powerOfTen(value.scale);
    const multiples = roundRatio(numerator, denominator, mode);
    return normalize(multiples * multiple.coefficient, multiple.scale);
}`).statements[0];
ok(first && pattern);
bind(pattern, first, holes);
for (const [key, term] of Object.entries({
	"multiple.coefficient": "step",
	"0n": "0",
	"spec.multiple": "multiple",
	"spec.rounding": "mode",
	undefined: "false",
	result: "result",
}))
	atoms.set(key, term);
operators.set("===", "=");
const quantization = read("QuantizeAdmission.smt2")
	.replace("@limit", String(bound))
	.replace("@expected", `1${"0".repeat(1024)}`)
	.replace("@overflow", emit(overflow))
	.replace(/@(\w+)/g, (_, key: string) => {
		const node = holes.get(`$${key}`);
		ok(node, key);
		holes.delete(`$${key}`);
		return emit(node);
	});
atoms.set("p", "ranked");
atoms.set("s.key", "key");
atoms.set("spec.aggregation", "kind");
atoms.set('"percentile"', "5");
const meterAdmission = read("MeterAdmission.smt2").replace(
	/@(\w+)/g,
	(_, key: string) => {
		const node = holes.get(`$${key}`);
		ok(node, key);
		holes.delete(`$${key}`);
		return emit(node);
	},
);
atoms.set("p", "prob");
const riskBindings = new Map(atoms);
for (const [key, term] of Object.entries({
	"units.coefficient": "units",
	"a.units": "a",
	"b.units": "b",
	"right.risk.perOutcome": "(not (ratioMissing other))",
	"left.risk.perOutcome": "(not (ratioMissing units))",
}))
	atoms.set(key, term);
function scaleBound(term: string) {
	const scales = new Map([
		["mean", "previous"],
		["x", "incoming"],
		["units", "unitScale"],
		["value", "outcomeScale"],
		["prob", "0"],
		["*", "product"],
		["+", "align"],
	]);
	return term.replace(/[a-z]+|[+*]/g, (key) => {
		const scale = scales.get(key);
		ok(scale, key);
		return scale;
	});
}
const riskDomain = read("RiskDomain.smt2")
	.replace("@meanScale", scaleBound(compiled.get("mean") ?? ""))
	.replace("@weightedScale", scaleBound(compiled.get("unit") ?? ""))
	.replace("@accept", compiled.get("accept") ?? "")
	.replace(/@(\w+)/g, (_, key: string) => {
		const node = holes.get(`$${key}`);
		ok(node, key);
		holes.delete(`$${key}`);
		return emit(node);
	});
atoms.clear();
for (const [key, value] of riskBindings) atoms.set(key, value);
strictEqual(holes.size, 1);
const script = lines
	.join("\n")
	.replace("@interval", withinRank("less", "through", "(* rank size)"))
	.replace("; rank", `(define-fun index () Int ${emit(index)})`);
const check = (body: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:45"], {
		encoding: "utf8",
		input: body,
	}).trim();
strictEqual(check(runs), "unsat\nunsat\nsat\nsat\nsat");
for (const [from, to] of [
	[mergeTerm(pick), "false"],
	["(<= (ite", "(< (ite"],
	["(div (+ lo hi) 2)", "lo"],
	["(- rank consumed 1)", "(- rank consumed 2)"],
	["(- weak (ite", "(+ weak (ite"],
] as const)
	strictEqual(
		check(runs.replaceAll(from, to)).split("\n")[from.includes("div") ? 0 : 1],
		"sat",
		from,
	);
const tail = "\nunsat\nsat".repeat(specs.size);
strictEqual(check(script), `sat\nunsat${tail}`);
strictEqual(check(script.replace("9999", "10000")), `sat\nsat${tail}`);
strictEqual(
	check(script.replace("9999) 10000)", "9999) 10001)")),
	`sat\nsat${tail}`,
);
const emptyRank = `(declare-const rank Int)(define-fun size () Int 0)(assert (distinct ${emit(index)} (- 1)))(check-sat)`;
strictEqual(check(emptyRank), "unsat");
console.log("Commercial selection, risk and measurement obligations passed");
const ratio = parse(read("../dist/kernel.js")).statements.find(
	(node) => ts.isFunctionDeclaration(node) && node.name?.text === "ratioLess",
);
ok(ratio && ts.isFunctionDeclaration(ratio));
const signature = parse("export function ratioLess(a,b,c,d){return $ratio;}")
	.statements[0];
ok(signature);
const kernel = new Map<string, ts.Node>();
bind(signature, ratio, kernel);
const comparison = kernel.get("$ratio");
ok(comparison);
for (const [id, term] of Object.entries({
	a: "(expected s)",
	b: "(units s)",
	c: "(expected t)",
	d: "(units t)",
}))
	atoms.set(id, term);
const kernelTerm = emit(comparison);
const order = read("CommercialOrder.smt2")
	.replace("@terms", predicates.join(" "))
	.replace("@ratio", kernelTerm);
strictEqual(check(order), "sat\nunsat\nsat\nsat\nsat\nunsat");
for (const expression of [
	...predicates,
	"(hasUnits s) (not (ratioLess t s))",
	kernelTerm,
]) {
	const mutant = order.replace(
		expression,
		expression === kernelTerm ? "(> (expected s) (expected t))" : "true",
	);
	strictEqual(check(mutant).split("\n")[1], "sat", expression);
}
console.log(
	"Commercial dominance and objective ordering proved across all six objectives",
);
for (const [term, change] of [
	["(ite replace a b)", "b"],
	["(ite blocked b a)", "b"],
	["(ite (and (not blocked) (covers a b)) a b)", "a"],
	["(or existing samePlan)", "existing"],
] as const)
	strictEqual(
		check(order.replace(term, change)).split("\n").at(-1),
		"sat",
		term,
	);
const identity = read("Information.smt2").match(
	/^\(assert (\(= \(= node peer\).*)\)$/m,
)?.[1];
ok(identity);
const history = read("History.smt2").replace("@identity", identity);
const interning = history.replace("@fresh", emit(fresh));
strictEqual(check(interning), "unsat\nunsat\nsat\nsat\nunsat");
for (const [from, to] of [
	["(store ids current node)", "(store ids earlier node)"],
	["(ite known (select ids current)", "(ite known 0"],
	["(edge previous signal)", "(edge previous 0)"],
	["(edge previous signal)", "(edge 0 signal)"],
	["(select ids current) (+ nodes 1)", "(select ids current) nodes"],
] as const)
	strictEqual(check(interning.replace(from, to)).split("\n")[1], "sat", from);
console.log(
	"History assignment establishes the replay identity at every prefix",
);
const separable =
	ledgerKernel +
	read("Separable.smt2").replace(
		"@less",
		`(let ((x candidate)(y baseline)) ${emit(cheaper)})`,
	);
strictEqual(check(separable), "sat\nunsat\nsat\nunsat\nsat");
for (const [from, to, index] of [
	["(advance isolated)", "isolated", 1],
	["(beginFrame start)", "(beginFrame original)", 1],
	["(or (not found)", "(or found", 3],
	["(finish (step state", "(finish (step start", 3],
	["(<= (peak original) (peak other))", "true", 3],
	["(<= baseline rival)", "true", 3],
] as const)
	strictEqual(
		check(separable.replace(from, to)).split("\n")[index],
		"sat",
		from,
	);
console.log(
	"Compiled independent frame selection preserves cash and peak exposure across refunds",
);
const dependencies = new Set<string>();
function reads(node: ts.Node) {
	if (ts.isCallExpression(node) && node.expression.getText() === "read") {
		const input = node.arguments[0];
		ok(input && node.arguments.length === 1);
		const ref = ts.isBinaryExpression(input) ? input.left : input;
		if (ref.getText() === "outcome") return;
		ok(
			ts.isPropertyAccessExpression(ref) || ref.getText() === "exchange",
			ref.getText(),
		);
		if (!ref.getText().startsWith("test."))
			dependencies.add(ref.getText().replace(/^spec\./, "value."));
	}
	ts.forEachChild(node, reads);
}
reads(parse(read("../dist/journal.js")));
const independent = parse(read("../dist/commercial.js")).statements.find(
	(n) => ts.isFunctionDeclaration(n) && n.name?.text === "independent",
);
ok(independent);
const guarded = new Set<string>();
function guards(node: ts.Node) {
	if (
		ts.isCallExpression(node) &&
		ts.isPropertyAccessExpression(node.expression) &&
		ts.isArrayLiteralExpression(node.expression.expression) &&
		node.expression.name.text === "every" &&
		node.arguments[0]?.getText() === "external"
	) {
		for (const item of node.expression.expression.elements)
			guarded.add(item.getText().replace(/^p\./, ""));
	}
	ts.forEachChild(node, guards);
}
guards(independent);
strictEqual(guarded.size, dependencies.size);
for (const read of dependencies) ok(guarded.has(read), read);
const recent = parse(read("../dist/kernel.js")).statements.find(
	(node) => ts.isFunctionDeclaration(node) && node.name?.text === "recent",
);
ok(recent && ts.isFunctionDeclaration(recent));
const recentPredicate = parse(
	"export function recent(t,now,span){return $test;}",
).statements[0];
ok(recentPredicate);
const guard = new Map<string, ts.Node>();
bind(recentPredicate, recent, guard);
const test = guard.get("$test");
ok(test);
for (const name of ["t", "now", "span"]) atoms.set(name, name);
const scan = read("SampleWindow.smt2")
	.replace("@recent", emit(test))
	.replace("@probe", emit(probe));
strictEqual(check(scan), "unsat\nunsat\nunsat\nsat\nsat\nsat\nunsat");
for (const [from, to, index] of [
	["(> t (- now span))", "(>= t (- now span))", 2],
	["(- cursor 1)", "cursor", 2],
	["(store histories source", "(store histories channel", 6],
	["(store prior (select lengths source) now)", "(store prior i now)", 6],
] as const)
	strictEqual(check(scan.replace(from, to)).split("\n")[index], "sat", from);
function riskTerm(id: string) {
	const term = compiled.get(id);
	ok(term, id);
	return term;
}
const share = kernelTerms.get("tailShare");
ok(share);
const interval = tailInterval("mass", "prefix", "prob");
const risk = read("RiskFold.smt2").replace(
	"; risk",
	`
(define-fun smaller ((a Real)(b Real)) Real (ite (< a b) a b))
(define-fun larger ((a Real)(b Real)) Real (ite (> a b) a b))
(define-fun mass () Int ${riskTerm("mass")})
(define-fun referenceShare () Real ${interval.share})
(define-fun referenceBoundary () Bool ${interval.boundary})
(define-fun share () Int (let ((p prob)) ${share}))
(define-fun replace () Bool ${riskTerm("percentile")})
(define-fun exceeded () Bool ${riskTerm("breach")})
(define-fun nextMean () Real ${riskTerm("mean")})
(define-fun nextUnits () Real ${riskTerm("unit")})
(define-fun reject () Bool (let ((violations (+ violations (ite (and budgeted exceeded) prob 0)))) ${riskTerm("accept")}))`,
);
strictEqual(check(risk), "sat\nunsat\nsat\nsat");
for (const [id, wrong] of [
	["percentile", "false"],
	["breach", "false"],
	["unit", "units"],
	["mean", "mean"],
	["accept", "true"],
] as const)
	strictEqual(
		check(risk.replace(riskTerm(id), wrong)).split("\n")[1],
		"sat",
		id,
	);
strictEqual(check(risk.replace(share, "0")).split("\n")[1], "sat");
strictEqual(check(decision), "sat\nunsat\nsat\nsat\nsat\nsat");
for (const [before, after] of [
	["(and (< i width) eligible)", "(< i width)"],
	["(< i count)", "(<= i count)"],
	["(or (not eligible) (not posted))", "(not posted)"],
	["(= index (- 1))", "(< index 0)"],
	["(= mode 1)", "false"],
	["(store filtered available cursor)", "(store filtered cursor cursor)"],
	["(+ 1 digit)", "digit"],
] as const)
	strictEqual(
		check(decision.replace(before, after)).split("\n")[1],
		"sat",
		before,
	);
strictEqual(check(admission), "sat\nunsat\nsat\nsat");
for (const [from, to] of [
	["(distinct seen size)", "false"],
	["(distinct actual required)", "false"],
	["(distinct frames width)", "false"],
	["(distinct mass 10000)", "(> mass 10000)"],
	["(> active length)", "(>= active length)"],
	["(not outcome)", "outcome"],
	["(not hasBudget)", "hasBudget"],
] as const)
	strictEqual(check(admission.replace(from, to)).split("\n")[1], "sat", from);
const peak = kernelTerms.get("peakAfter");
const addAligned = kernelTerms.get("addAligned");
ok(peak && addAligned);
const meter = read("MeterFold.smt2")
	.replace("@latest", emit(latest))
	.replace("@peak", peak)
	.replace("@sum", addAligned)
	.replace("@aggregate", riskTerm("aggregate"));
strictEqual(check(meter), "sat\nunsat\nsat\nsat");
for (const [from, to] of [
	[peak, "a"],
	[addAligned, "(- a b)"],
	["(+ (+ size 1) (- 1))", "0"],
	["(store seen id true)", "seen"],
	["(ite (select seen id) 0 1)", "1"],
	["(store prior size sample)", "prior"],
] as const)
	strictEqual(check(meter.replace(from, to)).split("\n")[1], "sat", from);
const snapshot =
	decision.slice(0, decision.indexOf("(check-sat)")) +
	read("ChoiceSnapshot.smt2")
		.replace("@chosen", chosenIteration("index", "rule", "count", "i"))
		.replace(
			"@predicate",
			requiresEligibility("chosen", "entryEligible", "eligible", "(= i 0)"),
		);
strictEqual(check(snapshot), "sat\nunsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(> count i)", "(>= count i)"],
	["(= index rule)", "true"],
	["(and chosen (> i 0))", "(> i 0)"],
	["(=> chosen (ite", "(=> true (ite"],
	["(ite chosen updated working)", "updated"],
	["(= i 0) entryEligible eligible", "(= i 0) entryEligible entryEligible"],
	["(and readableAtEntry\n", "(and readableNow\n"],
] as const)
	strictEqual(check(snapshot.replace(from, to)).split("\n")[1], "sat", from);
const successor = read("Successor.smt2");
const advanceScan = successor.slice(
	successor.indexOf("(declare-const depth"),
	successor.indexOf("(define-fun done"),
);
ok(advanceScan.includes("(define-fun latest"));
const acceptsScore = riskDomain.match(
	/^\(define-fun admitted \(\) Bool (.*)\)$/m,
)?.[1];
ok(acceptsScore);
const assumedAdmission = order.indexOf("(assert (and (admitted a)");
ok(assumedAdmission > 0);
const scoredOrder =
	order.slice(0, assumedAdmission) +
	read("ScoreAdmission.smt2").replace(
		"@admission",
		acceptsScore
			.replaceAll(/\bviolations\b/g, "(breach s)")
			.replaceAll(/\bunit\b/g, "(= objective 5)")
			.replaceAll(/\bunits\b/g, "(units s)"),
	);
const winner = [
	scoredOrder,
	successor
		.split("(check-sat)")[0]
		?.replace("(set-logic QF_LIA)", "")
		.replace("(< (+ index 1) width)", traversal("open")),
	read("TreeRank.smt2").split("(check-sat)")[0],
	advanceScan,
	"(assert (= earlierPending (> pending 0)))",
	read("CommercialWinner.smt2")
		.replace("@replace", traversal("replace"))
		.replace("@continue", traversal("continue"))
		.replace("@done", traversal("done")),
].join("\n");
strictEqual(
	check(winner),
	"sat\nunsat\nsat\nsat\nsat\nsat\nsat\nunsat\nsat\nsat\nsat\nsat\nsat\nsat\nsat",
);
for (const [from, to] of [
	["(< probe planEnd)", "(<= probe planEnd)"],
	["(<= planStart probe)", "(< planStart probe)"],
	["plansSeen owner)", "plansSeen (- 1))"],
	["(< nextOwner plansSeen)", "(<= nextOwner plansSeen)"],
	["(+ planStart planWidth)", "(+ planStart planWidth 1)"],
] as const)
	strictEqual(check(winner.replace(from, to)).split("\n")[7], "sat", from);
for (const [from, to] of [
	["(and scored (accepts a))", "(accepts a)"],
	["(= (units s) 0)", "false"],
	["(> (breach s) bound)", "false"],
	["(=> seen (eligibleScore b))", "true"],
	["(and feasible (or (not seen) (less a b)))", "(or (not seen) (less a b))"],
	["(or (not seen) (less a b))", "(or (not seen) (not (less b a)))"],
	["(ite replaceWinner position incumbent)", "position"],
	["(< probe planStart)", "(<= probe planStart)"],
	["(< visits limit)", "(<= visits limit)"],
	["(< latest 0)", "(<= latest 0)"],
	["(ite anyFeasible 1 2)", "1"],
	["(= earlierPending (> pending 0))", "true"],
	["(= unvisitedBelow false)", "true"],
	["(< (+ index 1) width)", "(<= (+ index 1) width)"],
] as const)
	strictEqual(check(winner.replace(from, to)).split("\n")[1], "sat", from);
for (const key of ["a", "b", "c", "d"]) atoms.set(key, key);
atoms.set("a.cost", "a");
atoms.set("b.cost", "c");
const scaledOrder = read("ScoreOrder.smt2")
	.replace("@unit", emit(byUnit))
	.replace("@less", emit(byCost))
	.replace("@ratio", emit(comparison));
strictEqual(check(scaledOrder), "sat\nunsat\nsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(ite unit (<", "(ite false (<"],
	["(< a c)", "(<= a c)"],
	["(* a d)", "(* a b)"],
	["(scale v)", "(scale u)"],
	["(> factor 0)", "true"],
] as const)
	strictEqual(check(scaledOrder.replace(from, to)).split("\n")[1], "sat", from);
const scaling = `(set-logic QF_LIA)
(declare-const scale Int)
(define-fun exponent () Int ${riskTerm("precision")})
(assert (and (<= 0 scale) (<= scale 512)))
(assert (or (< exponent 0) (distinct (+ scale exponent) 512)))
(check-sat)`;
strictEqual(check(scaling), "unsat");
strictEqual(check(scaling.replace("(- 512 scale)", "(- 511 scale)")), "sat");
for (let scale = 0; scale <= 512; scale++)
	strictEqual(10n ** BigInt(scale) * 10n ** BigInt(512 - scale), 10n ** 512n);
const offset = kernelTerms.get("roundingOffset");
ok(offset);
const refinement =
	arithmetic + read("RoundingRefinement.smt2").replace("@offset", offset);
strictEqual(check(refinement), "unsat\nsat\nunsat\nsat\nsat\nsat\nsat\nunsat");
for (const [from, to] of [
	["(ceil (- x 0.5))", "(floor (- x 0.5))"],
	["(floor (+ x 0.5))", "(ceil (+ x 0.5))"],
	["(=> (< q 0) (<= residual 0))", "true"],
	["(offset residual 1.0)", "0"],

	["(* x 1000000000000000000.0)", "x"],
] as const)
	strictEqual(check(refinement.replace(from, to)).split("\n")[2], "sat", from);
strictEqual(
	check(refinement.replace("(* residual denominator)", "residual")).split(
		"\n",
	)[7],
	"sat",
);
const lot =
	ledgerKernel +
	arithmetic.replace("(set-logic ALL)", "") +
	read("LotRefinement.smt2")
		.replace("@credit", choose("issue", "quantity"))
		.replace("@initial", choose("activeDebit", "quantity"))
		.replace("@difference", debitDifference("symbolicLeft", "symbolicDue"))
		.replace("@left", debitRemainder("difference"))
		.replace("@due", debitShortfall("difference"));
strictEqual(check(lot), "sat\nunsat\nsat\nsat\nsat\nsat\nsat\nunsat\nsat\nsat");
for (const [from, to] of [
	["(- symbolicLeft symbolicDue)", "(- symbolicDue symbolicLeft)"],
	["(larger 0 difference)", "difference"],
	["(larger 0 (- difference))", "0.0"],
	["(ite activeDebit quantity 0.0)", "quantity"],
	["(and eligible existsHere", "(and existsHere"],
	["(step current consume id 0)", "(step current consume probe 0)"],
	["(ite execute (step current consume id 0) current)", "current"],
] as const)
	strictEqual(check(lot.replace(from, to)).split("\n")[1], "sat", from);
for (const [from, to] of [
	["(ite issue quantity 0.0)", "quantity"],
	["(ite issue countBefore (- 1))", "slot"],
	["(store slots slot", "(store slots earlier"],
	[
		"(step before credit fresh quantity)",
		"(step before credit probe quantity)",
	],
	["(ite issue 1 0)", "1"],
] as const)
	strictEqual(check(lot.replace(from, to)).split("\n")[7], "sat", from);
const rebate = kernelTerms.get("rebateDue");
ok(rebate);
const mapping = new Map(
	Object.entries({
		reverse: reverses("delta", "quantity"),
		magnitude: choose("reverse", "(- quantity)", "quantity"),
		refund: signedFlow("quantity", "fx", true),
		charge: signedFlow("quantity", "fx", false),
		change: choose("run", "amountRef"),
		rebate,
		total: sum(["(total s)", "change"]),
		subtotal: sum(["(subtotal s)", "change"]),
		paid: sum(["(readAt (paid s) probe)", "local"]),
		lines: sum(["(readAt (lines s) probe)", "local"]),
		variable: choose("writes", "quantity", "previous"),
		defined: any(["hadValue", "writes"]),
		counter: sum(["priorCount", choose("selected", "1")]),
		peak: framePeak("(peak s)", "(total s)"),
		index: sum(["entryCount", choose("run", "1")]),
	}),
);
const ledger = (mutant?: string, wrong?: string) =>
	postingKernel +
	arithmetic.replace("(set-logic ALL)", "") +
	read("LedgerRefinement.smt2").replace(/@(\w+)/g, (_, key: string) => {
		const term = key === mutant ? wrong : mapping.get(key);
		ok(term, key);
		return term;
	});
strictEqual(check(ledger()), "sat\nunsat\nsat\nsat\nsat\nsat\nsat");
for (const [key, wrong] of [
	["reverse", "false"],
	["magnitude", "quantity"],
	["refund", "0.0"],
	["charge", "0.0"],
	["change", "amountRef"],
	["rebate", "false"],
	["total", "(total s)"],
	["subtotal", "(subtotal s)"],
	["paid", "(readAt (paid s) probe)"],
	["lines", "(readAt (lines s) probe)"],
	["variable", "previous"],
	["defined", "hadValue"],
	["counter", "priorCount"],
	["peak", "(peak s)"],
	["index", "entryCount"],
] as const) {
	strictEqual(check(ledger(key, wrong)).split("\n")[1], "sat", key);
}
const ranks = read("StableRank.smt2")
	.replace("@earlierCost", precedes("x", "y", true, true))
	.replace("@laterCost", precedes("x", "y", false, true))
	.replace("@earlierMeter", precedes("x", "y", true, false))
	.replace("@laterMeter", precedes("x", "y", false, false));
strictEqual(check(ranks), "sat\nunsat\nsat\nunsat\nsat\nsat");
for (const [from, to, index] of [
	["(>= x y)", "(> x y)", 1],
	["(> x y)", "(>= x y)", 1],
	["(<= x y)", "(< x y)", 1],
	["(< x y)", "(<= x y)", 1],
	["(precedes x i z k) w 0", "(precedes x i z k) 1 0", 3],
	["(=> (= left right) (= i k))", "true", 3],
	["(=> (< left right) (precedes x i z k))", "true", 3],
	["(bit (precedes y j x i))", "0", 1],
] as const)
	strictEqual(check(ranks.replace(from, to)).split("\n")[index], "sat", from);
ok(adjustmentTerm);
const valuation =
	arithmetic +
	read("ValuationRefinement.smt2").replace("@adjust", adjustmentTerm);
function valuationCase(mask: number) {
	const price = !!(mask & 1),
		divide = !!(mask & 2),
		deduct = !!(mask & 4),
		floor = !!(mask & 8),
		cap = !!(mask & 16);
	const spec: Parameters<typeof valuationTerms>[1] = {};
	if (price) spec.price = "price";
	if (divide) spec.per = "basis";
	if (deduct) spec.deduct = "deduction";
	if (floor) spec.minimum = "low";
	if (cap) spec.maximum = "high";
	const ref = valuationTerms("value", spec, (x) => x);
	const can = `(permitted ${divide} ${floor} ${cap})`;
	const exec = `(executable ${price ? "(* value price)" : "value"} ${divide} ${divide ? "basis" : "1.0"} ${deduct ? "deduction" : "0.0"} ${floor} low ${cap} high)`;
	return `(push)(assert ${can})(check-sat)(pop)
 (push)(assert (or (distinct ${ref.allowed} ${can}) (and ${can} (distinct ${ref.result} ${exec}))))(check-sat)(pop)\n`;
}
strictEqual(
	check(
		valuation + Array.from({ length: 32 }, (_, i) => valuationCase(i)).join(""),
	),
	"sat\nunsat\n".repeat(32).trim(),
);
for (const [mask, from, to] of [
	[1, "(* value price)", "(+ value price)"],
	[2, "(> basis 0)", "(>= basis 0)"],
	[2, "(display (/ value basis))", "(/ value basis)"],
	[4, "(- value deduction)", "(+ value deduction)"],
	[8, "(larger value low)", "value"],
	[16, "(smaller value high)", "value"],
	[24, "(<= low high)", "(< low high)"],
	[31, "(* value price)", "value"],
] as const)
	strictEqual(
		check(valuation + valuationCase(mask).replace(from, to)),
		"sat\nsat",
		from,
	);

strictEqual(
	check(precisionCheck),
	"sat\nunsat\nsat\nsat\nsat\nunsat\nsat\nsat\nsat",
);
for (const [from, to] of [
	["(mod c 10)", "(mod c 5)"],
	["(div c 10)", "(div c 11)"],
	["(- scale 1)", "scale"],
	["(ite (= c 0) 0", "(ite (= c 0) scale"],
	["(<= scale 513)", "(< scale 513)"],
	["(< magnitude (* 10 limit))", "(<= magnitude (* 10 limit))"],
] as const) {
	ok(precisionCheck.includes(from));
	strictEqual(
		check(precisionCheck.replace(from, to)).split("\n")[5],
		"sat",
		from,
	);
}
for (const [from, to] of [
	["(<= x (- limit))", "(< x (- limit))"],
	["(>= x limit)", "(> x limit)"],
	["(> scale 512)", "(>= scale 512)"],
	[String(bound), String(bound / 10n)],
] as const)
	strictEqual(
		check(precisionCheck.replace(from, to)).split("\n")[1],
		"sat",
		from,
	);
console.log(
	"Signed coefficient admission is symmetric at every commercial scale",
);

strictEqual(check(quantization), `sat\nunsat${"\nsat".repeat(5)}`);
for (const [from, to] of [
	["(= multiple false)", "multiple"],
	["(distinct mode false)", "(not mode)"],
	["(<= step 0)", "(< step 0)"],
	["(not result)", "result"],
	["(rejects rounded decimals)", "(rejects raw places)"],
	["(rejects raw places)", "(rejects rounded decimals)"],
] as const)
	strictEqual(
		check(quantization.replace(from, to)).split("\n")[1],
		"sat",
		from,
	);
console.log(
	"Quantization selects precision checks and errors for every mode and nonnegative step",
);

strictEqual(check(meterAdmission), `sat\nunsat${"\nsat".repeat(5)}`);
for (const [from, to] of [
	["(distinct ranked false)", "(not ranked)"],
	["(= kind 5)", "(= kind 4)"],
	["(= key false)", "key"],
	["(not result)", "result"],
	["(not result)) 7", "result) 7"],
	["(ite (= error 0) sampleError error)", "sampleError"],
	["(distinct failure 0)", "(and (distinct kind 2) (distinct failure 0))"],
] as const)
	strictEqual(
		check(meterAdmission.replace(from, to)).split("\n")[1],
		"sat",
		from,
	);
console.log(
	"Meter admission preserves first sample failure before identity and empty-window checks",
);

strictEqual(check(riskDomain), `sat\nunsat${"\nsat".repeat(4)}`);
for (const [from, to] of [
	["(> scale 512)", "(>= scale 512)"],
	["(product incoming 0)", "(product incoming 1)"],
	["(product outcomeScale 0)", "(product outcomeScale 1)"],
	["(= units 0)", "(<= units 1)"],
	["(<= a 0)", "(< a 0)"],
	["(<= b 0)", "(< b 0)"],
	["(ratioMissing other)", "(ratioMissing units)"],
	["(distinct (not (ratioMissing units)) false)", "true"],
] as const)
	strictEqual(check(riskDomain.replace(from, to)).split("\n")[1], "sat", from);
console.log("Risk fold preserves score scale and both unit comparator domains");
const repeatCount = decision.match(
	/^\(define-fun count \(\) Int (.*)\)$/m,
)?.[1];
ok(repeatCount);
const replayCounts = read("PolicyReplay.smt2")
	.replace("@repeat", repeatCount)
	.replace("@chosen", chosenIteration("index", "rule", "times", "i"));
strictEqual(check(replayCounts), "sat\nunsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	[repeatCount, "digit"],
	["(store digits here (- count 1))", "(store digits here count)"],
	[
		"(select (select recorded probe) rule)",
		"(select (select recorded here) rule)",
	],
	["index (runCount digit)", "rule (runCount digit)"],
	["(= width 1) 1 times", "(= width 1) 0 times"],
	["(store assignments here index)", "(store assignments probe index)"],
	["(> times i)", "(>= times i)"],
] as const)
	strictEqual(
		check(replayCounts.replace(from, to)).split("\n")[1],
		"sat",
		from,
	);
console.log(
	"Per-rule symbolic quantities and per-decision replay digits preserve every selected iteration",
);
const replayBindings = new Map([
	["key", "`${prefix}:${j}`"],
	[
		"pick",
		'group.mode==="all"?undefined:p.choice(key,group.mode==="one"?0:-1,group.rules.length-1,)',
	],
	["width", "rule.repeat??1"],
	["times", 'pick&&width>1?p.choice(`${key}/${k}`,1,width):"1"'],
]);
function bindReplay(node: ts.Node) {
	if (
		ts.isForOfStatement(node) &&
		node.expression.getText() === "plan.decisions.entries()"
	) {
		strictEqual(node.initializer.getText(), "const [j, group]");
		function visitRule(n: ts.Node) {
			if (ts.isVariableDeclaration(n)) {
				const id = n.name.getText(),
					source = replayBindings.get(id);
				if (source !== undefined) {
					const expression = parse(source).statements[0];
					ok(
						n.initializer && expression && ts.isExpressionStatement(expression),
					);
					bind(expression.expression, n.initializer, new Map());
					replayBindings.delete(id);
				}
			}
			ts.forEachChild(n, visitRule);
		}
		visitRule(node.statement);
	}
	ts.forEachChild(node, bindReplay);
}
bindReplay(
	ts.createSourceFile(
		"scenario.mts",
		read("scenario.mts"),
		ts.ScriptTarget.ESNext,
		true,
	),
);
strictEqual(replayBindings.size, 0);
const historyCode = read("history-index.mts");
const compiledHistory = ts.transpileModule(historyCode, {
	compilerOptions: {
		target: ts.ScriptTarget.ESNext,
		module: ts.ModuleKind.ESNext,
	},
}).outputText;
bind(
	parse(`export function historyIndex(){
 const levels=new Map();
 let size=0n;
 return (parent,signal)=>{
 let children=levels.get(parent);
 if(!children){children=new Map();levels.set(parent,children);}
 const found=children.get(signal);
 if(found!==undefined)return found;
 size+=1n;
 children.set(signal,size);
 return size;
 };
}`),
	parse(compiledHistory),
	new Map(),
);
const indexProof = read("HistoryIndex.smt2");
strictEqual(check(indexProof), "sat\nunsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(select levels (parent current))", "(select levels 0)"],
	["(select group (label current))", "(select group 0)"],
	["(store levels (parent current)", "(store levels 0"],
	[
		"(store group (label current) chosen)",
		"(store empty (label current) chosen)",
	],
	["(ite (= found 0) (+ size 1) found)", "(+ size 1)"],
] as const)
	strictEqual(check(indexProof.replace(from, to)).split("\n")[1], "sat", from);
const meterWitness = read("MeterWitness.smt2")
	.replace("@earlier", precedes("a", "b", true, false))
	.replace("@later", precedes("a", "b", false, false))
	.replace(
		"@bit",
		`(ite (< u v) ${rankBit("a", "b", true)} ${rankBit("a", "b", false)})`,
	)
	.replaceAll("@leftRank", atRank("left", "rank"))
	.replaceAll("@rightRank", atRank("right", "rank"));
strictEqual(check(meterWitness), "sat\nunsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(ite (<= a b) 1 0)", "(ite (< a b) 1 0)"],
	["(ite (< a b) 1 0)", "(ite (<= a b) 1 0)"],
	["(+ left (bit z k x i))", "(+ left 1)"],
	["(+ right (bit z k y j))", "right"],
	["(+ a (seen n))", "a"],
	["(= left (- rank 1))", "(= left (- rank 2))"],
] as const)
	strictEqual(
		check(meterWitness.replace(from, to)).split("\n")[1],
		"sat",
		from,
	);
function replaySeparator(file: string, group: string) {
	const source = ts.createSourceFile(
		file,
		read(file),
		ts.ScriptTarget.ESNext,
		true,
	);
	const fields = new Map<string, ts.TemplateExpression>();
	function visitSlot(node: ts.Node) {
		if (
			ts.isVariableDeclaration(node) &&
			["key", "slot"].includes(node.name.getText())
		) {
			const value = node.initializer;
			ok(value && ts.isTemplateExpression(value) && value.head.text === "");
			ok(!fields.has(node.name.getText()));
			fields.set(node.name.getText(), value);
		}
		ts.forEachChild(node, visitSlot);
	}
	visitSlot(source);
	const key = fields.get("key"),
		slot = fields.get("slot");
	ok(key && slot);
	strictEqual(key.templateSpans.length, 2);
	strictEqual(slot.templateSpans.length, 1);
	const [prefix, index] = key.templateSpans;
	const suffix = slot.templateSpans[0];
	ok(prefix && index && suffix);
	strictEqual(prefix.expression.getText(), "frame.prefix");
	strictEqual(index.expression.getText(), group);
	strictEqual(index.literal.text, "");
	strictEqual(suffix.expression.getText(), "key");
	strictEqual(suffix.literal.text, "/quantity");
	return prefix.literal.text;
}
const coordinates = read("PolicyKeys.smt2");
for (const separator of new Set([
	replaySeparator("../dist/commercial.js", "j"),
	replaySeparator("visits.mts", "groupIndex"),
	":",
])) {
	const proof = coordinates
		.replace("@separator", JSON.stringify(separator))
		.replace("@suffix", '"/"');
	strictEqual(check(proof), "sat\nunsat\nunsat\nsat\nsat\nsat\nunsat\nsat");
}
for (const [separator, suffix, line] of [
	['""', '"/"', 1],
	['"1"', '"/"', 1],
	['"/"', '""', 2],
	['":"', '"0"', 2],
] as const) {
	const mutant = coordinates
		.replace("@separator", separator)
		.replace("@suffix", suffix);
	strictEqual(check(mutant).split("\n")[line], "sat");
}
console.log(
	"Runtime and verifier policy keys distinguish every prefix, decision and quantity slot",
);
const encodedIndex =
	indexProof.slice(0, indexProof.indexOf("(check-sat)")) +
	read("HistoryEncoding.smt2").replace(
		"@increment",
		emit(fresh).replaceAll(/\bnodes\b/g, "size"),
	);
strictEqual(
	check(encodedIndex),
	"sat\nunsat\nsat\nsat\nsat\nsat\nunsat\nsat\nsat\nsat",
);
for (const [from, to] of [
	["(ite last 0 (+ offset 1))", "0"],
	["(ite last (+ completed 1) completed)", "completed"],
	["(<= size limit)", "true"],
	["(<= rows 10000)", "true"],
	["(<= width 4294967295)", "true"],
	["(ite fresh (+ size 1) size)", "(ite fresh (+ size 2) size)"],
] as const)
	strictEqual(
		check(encodedIndex.replace(from, to)).split("\n")[6],
		"sat",
		from,
	);
for (const [from, to] of [
	["(select signals (label current))", "(select signals 0)"],
	["(select bucket (parent current))", "(select bucket 0)"],
	["(ite fresh (+ size 1) size)", "(+ size 1)"],
	["(store signals (label current)", "(store signals 0"],
	[
		"(store bucket (parent current) counter)",
		"(store empty (parent current) counter)",
	],
	["(ite fresh counter existing)", "counter"],
] as const)
	strictEqual(
		check(encodedIndex.replace(from, to)).split("\n")[1],
		"sat",
		from,
	);
console.log(
	"Signal-first history agrees with the parent-first verifier on every edge",
);
const commercialFrontier = scoredOrder + read("CommercialFrontier.smt2");
strictEqual(
	check(commercialFrontier),
	"sat\nunsat\nsat\nsat\nsat\nunsat\nsat\nsat\nsat\nsat\nsat",
);
for (const [from, to] of [
	["(and scored (accepts a))", "scored"],
	["(eligibleScore b) (eligibleScore c)", "true (eligibleScore c)"],
	["(and feasible (not blocked))", "feasible"],
	["(and feasible (not blocked))", "(not blocked)"],
	["(not (covers a b))", "(not (covers b a))"],
	["(ite keep b a)", "b"],
	["(ite keep rankB rankA)", "rankA"],
	["(<= i j)", "true"],
	["(< i j)", "(<= i j)"],
] as const)
	strictEqual(
		check(commercialFrontier.replace(from, to)).split("\n")[1],
		"sat",
		from,
	);
console.log(
	"Commercial frontier insertion preserves the earliest equivalent representative and removes exactly the dominated policies",
);
for (const [from, to] of [
	["(or earlierHit (not hit))", "(not hit)"],
	["witness seen))", "witness (+ seen 1)))"],
	["(ite keep 1 0)", "(ite keep 0 1)"],
	["(ite insert 1 0)", "0"],
] as const)
	strictEqual(
		check(commercialFrontier.replace(from, to)).split("\n")[5],
		"sat",
		from,
	);

const classifier = parse(read("visits.mts")).statements.find(
	(s) => ts.isFunctionDeclaration(s) && s.name?.text === "searchError",
);
ok(classifier && ts.isFunctionDeclaration(classifier));
const firstGuard = classifier.body?.statements[0];
const skeleton =
	parse(`if(error.message==="invalid rounding multiple" || error.message==="rounding requires a multiple"){
const badSources=new Set((r.measurements??[]).filter((m)=>$missing?$mode:$zero,).map((m)=>m.source),);
if(r.scenarios.some((s)=>s.frames.some((f)=>f.samples?.some((sample)=>badSources.has(sample.name)),),))return false;
}`).statements[0];
ok(skeleton && firstGuard);
const phaseHoles = new Map<string, ts.Node>();
bind(skeleton, firstGuard, phaseHoles);
for (const [key, value] of Object.entries({
	"m.multiple": "multiple",
	"m.rounding": "mode",
	"amount(m.multiple).coefficient": "step",
}))
	atoms.set(key, value);
const phase = quantization.slice(
	quantization.indexOf("(declare-const raw"),
	quantization.indexOf("(check-sat)"),
);
ok(phase.includes("define-fun actual"));
const routing = read("RoundingPhase.smt2")
	.replace("(declare-const probe", phase + "(declare-const probe")
	.replace("@recent", emit(test))
	.replace(/@(\w+)/g, (_, key: string) => {
		const node = phaseHoles.get(`$${key}`);
		ok(node, key);
		return emit(node);
	});
strictEqual(check(routing), "unsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(= step 0)", "(= step 1)"],
	["(distinct mode false)", "false"],
	["(store flagged source true)", "flagged"],
	["(or seen appended)", "appended"],
	["(and appended current)", "false"],
	["(or classified otherSources)", "classified"],
] as const)
	strictEqual(check(routing.replace(from, to)).split("\n")[0], "sat", from);
console.log(
	"Meter and valuation rounding errors select the correct replay phase across arbitrary source and frame prefixes",
);

const shortcut = parse(read("visits.mts")).statements.find(
	(node) => ts.isFunctionDeclaration(node) && node.name?.text === "collapsed",
);
const independencePattern =
	parse(`function collapsed(r:CommercialRequest,plan:CommercialPlan){
 if(r.scenarios.length!==1||r.outcome||plan.requirements?.length||plan.closing?.length||plan.decisions.length!==1)return false;
 const group=plan.decisions[0];
 if(group.mode!=="one")return false;
 const external=(ref?:string)=>ref===undefined||$regex.test(ref);
 for(const rule of group.rules){
 if(rule.limit||rule.repeat)return false;
 for(const test of rule.conditions??[])if(!external(test.left)||!external(test.right))return false;
 for(const p of rule.postings??[]){
 const v=p.value;
 if(p.kind!=="charge"||!$inputs.every(external))return false;
 }
 }
 return true;
}`).statements[0];
ok(independencePattern && shortcut);
const shortcutHoles = new Map<string, ts.Node>();
bind(independencePattern, shortcut, shortcutHoles);
const inputsNode = shortcutHoles.get("$inputs");
ok(inputsNode && ts.isArrayLiteralExpression(inputsNode));
const compared = inputsNode.elements.map((n) => {
	const item = n.getText();
	ok(item === "p.exchange" || /^v\.\w+$/.test(item));
	return item === "p.exchange" ? "exchange" : item.replace(/^v\./, "value.");
});
strictEqual(compared.length, guarded.size);
for (const dependency of guarded) ok(compared.includes(dependency), dependency);
const regex = shortcutHoles.get("$regex");
ok(regex && ts.isRegularExpressionLiteral(regex));
const alternatives =
	/^\/\^\(([a-z]+)\$\|([a-z]+:)\|\[([0-9])-([0-9])\]\)\/$/.exec(
		regex.getText(),
	);
ok(alternatives);
const [, exact, stem, low, high] = alternatives;
const replayRule = `(or absent (= ref "${exact}") (str.prefixof "${stem}" ref) (str.in_re (str.at ref 0) (re.range "${low}" "${high}")))`;
ok(ts.isFunctionDeclaration(independent) && independent.body);
const declaration = independent.body.statements[2];
ok(declaration && ts.isVariableStatement(declaration));
const external = declaration.declarationList.declarations[0]?.initializer;
ok(external && ts.isArrowFunction(external));
const guardsByText = new Map([
	["ref === undefined", "absent"],
	['ref === "at"', '(= ref "at")'],
	['ref.startsWith("meter:")', '(str.prefixof "meter:" ref)'],
	["/^[0-9]/.test(ref)", "(<= 48 (str.to_code (str.at ref 0)) 57)"],
]);
function referenceTerm(node: ts.Node): string {
	const term = guardsByText.get(node.getText());
	if (term) return term;
	ok(
		ts.isBinaryExpression(node) &&
			node.operatorToken.kind === ts.SyntaxKind.BarBarToken,
	);
	return `(or ${referenceTerm(node.left)} ${referenceTerm(node.right)})`;
}
const agreement = read("ShortcutAdmission.smt2")
	.replace("@runtime", referenceTerm(external.body))
	.replace("@replay", replayRule);
strictEqual(check(agreement), "unsat" + "\nsat".repeat(6));
for (const [from, to] of [
	['(= ref "at")', '(str.prefixof "at" ref)'],
	['"meter:"', '"meter"'],
	['(re.range "0" "9")', '(re.range "1" "9")'],
	["(or absent", "(or false"],
	["(not left)", "false"],
	["(not charge)", "false"],
	["limited repeated", "limited"],
	["(not one)", "false"],
] as const)
	strictEqual(check(agreement.replace(from, to)).split("\n")[0], "sat", from);
console.log(
	"Commercial replay and emitted shortcut admission agree for all references, dependency fields and rule prefixes",
);

const shortcuts: ts.IfStatement[] = [];
function collectChoice(node: ts.Node) {
	if (ts.isIfStatement(node) && node.expression.getText() === "shortcut[id]")
		shortcuts.push(node);
	ts.forEachChild(node, collectChoice);
}
const replayFile = parse(read("visits.mts"));
collectChoice(replayFile);
strictEqual(shortcuts.length, 1);
const pickPattern = parse(`if(shortcut[id]){
 let winner:number|undefined;
 let minimum:ReturnType<typeof signed>|undefined;
 for(const candidate of options){
 const rule=group.rules[candidate];
 ok(rule);
 const probe=journal(plan,r.currency);
 probe.begin(frame.at,frame.measured);
 if(!probe.execute(rule))continue;
 const price=signed(probe.finish().cash);
 if(!minimum||$lower){minimum=price;winner=candidate;}
 }
 if(winner===undefined)return;
 decisions.set(key,winner);
}`).statements[0];
const choice = shortcuts[0];
ok(choice && pickPattern);
const captures = new Map<string, ts.Node>();
bind(pickPattern, choice, captures);
const lower = captures.get("$lower");
ok(lower);
atoms.set("price", "x");
atoms.set("minimum", "y");
operators.set("compareDecimal", "compare");
const pickProof = read("ShortcutChoice.smt2")
	.replace("@runtime", emit(cheaper))
	.replace("@replay", emit(lower));
strictEqual(check(pickProof), "unsat\nunsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(< (compare x y) 0)", "(<= (compare x y) 0)"],
	["(= best (- 2)) (< (compare x y) 0)", "(= best (- 2)) false"],
	["(ite take cursor best)", "best"],
	["(ite take x y)", "y"],
	["(and available (or (not found)", "(and eligible (or (not found)"],
	["(or (not found)", "(or found"],
] as const)
	strictEqual(check(pickProof.replace(from, to)).split("\n")[1], "sat", from);
console.log(
	"Independent selection preserves the first feasible signed minimum at every executable and replay prefix",
);

const optionLoops: ts.ForOfStatement[] = [];
function collectGroups(node: ts.Node) {
	if (
		ts.isForOfStatement(node) &&
		node.expression.getText() === "plan.decisions.entries()"
	)
		optionLoops.push(node);
	ts.forEachChild(node, collectGroups);
}
collectGroups(replayFile);
strictEqual(optionLoops.length, 1);
const groups = optionLoops[0];
ok(groups && ts.isBlock(groups.statement));
const groupStatements = groups.statement.statements;
const optionalPattern = parse(`
const options: number[]=[];
for(const [i,rule] of group.rules.entries())
 if($replayInclude)options.push(i);
let index=decisions.get(key);
if(index===undefined){
 const optional=group.mode==="optional";
 const width=optional?options.length+1:options.length;
 if(!width)return;
 const digit=select(width);
 index=optional?digit===0?-1:options[digit-1]:options[digit];
 ok(index!==undefined);
 decisions.set(key,index);
}
if(index===-1)continue;
if(!options.includes(index))return;
const rule=group.rules[index];
ok(rule);
let quantity=1;
if(rule.repeat!==undefined){
 const slot=\`\${key}/quantity\`;
 quantity=decisions.get(slot)??$decoded;
 decisions.set(slot,quantity);
}
for(let i=0;i<quantity;i++)
 if(!book.eligible(rule)||!book.execute(rule))return;`);
const firstOption = groupStatements.indexOf(choice);
ok(firstOption >= 2);
const optionCode = [
	...groupStatements.slice(firstOption - 2, firstOption),
	...groupStatements.slice(firstOption + 1),
];
strictEqual(optionCode.length, optionalPattern.statements.length);
const cacheTerms = new Map<string, ts.Node>();
for (const [i, item] of optionalPattern.statements.entries()) {
	const step = optionCode[i];
	ok(step);
	bind(item, step, cacheTerms);
}
const optionalProof = read("OptionalChoice.smt2");
strictEqual(check(optionalProof), "unsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(ite optional 1 0)", "0"],
	["(- digit offset)", "digit"],
	["(< position 0)", "(<= position 0)"],
	["(+ available 1)", "available"],
	["(- digit 1)", "digit"],
	["9007199254740991", "4294967295"],
] as const)
	strictEqual(
		check(optionalProof.replace(from, to)).split("\n")[0],
		"sat",
		from,
	);
console.log(
	"Optional choices cover every eligible array index and the skip branch without extending the array",
);

const decodedCount = cacheTerms.get("$decoded");
ok(decodedCount);
atoms.set("select(rule.repeat)", "quantityDigit");
const decisionCache = read("DecisionCache.smt2")
	.replace("@translated", riskTerm("repeat").replace("digit", "runtimeDigit"))
	.replace("@decoded", emit(decodedCount));
strictEqual(check(decisionCache), "unsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(+ quantityDigit 1)", "quantityDigit"],
	["(ite known (select raw slot) quantityDigit)", "quantityDigit"],
	[
		"(ite known (select counts slot) (+ quantityDigit 1))",
		"(+ quantityDigit 1)",
	],
	["(store picks slot chosen)", "(store picks probe chosen)"],
	["(store raw slot runtimeDigit)", "raw"],
	["(store counts slot replayCount)", "counts"],
	["(= (select raw slot) (- 1))", "(<= (select raw slot) 0)"],
	["(ite known prior", "(ite false prior"],
	["(and optional (= digit 0))", "optional"],
] as const)
	strictEqual(
		check(decisionCache.replace(from, to)).split("\n")[0],
		"sat",
		from,
	);
console.log(
	"Shared policy decisions and repeat counts agree across first visits, skips and later ineligible observations",
);

const allLoop = parse(`if(group.mode==="all"){
 for(const rule of group.rules){
 for(let left=rule.repeat??1;$loop;left--){
 if($break)break;
 if($stop)return;
 }
 }
 continue;
}`).statements[0];
const allGroup = groupStatements[0];
ok(allGroup && allLoop);
strictEqual(firstOption, 4);
const allTerms = new Map<string, ts.Node>();
bind(allLoop, allGroup, allTerms);
atoms.set("left", "left");
const allReplay =
	decision.slice(0, decision.indexOf("(check-sat)")) +
	read("DecisionCountdown.smt2").replace(/@(\w+)/g, (_, key: string) => {
		const node = allTerms.get(`$${key}`);
		ok(node, key);
		return emit(node);
	});
strictEqual(check(allReplay), "unsat" + "\nsat".repeat(5));
for (const [from, to] of [
	["(> left 0)", "(> left 1)"],
	["(not (not eligible))", "(not eligible)"],
	["(ite (not posted) (- 1) 1)", "(ite posted (- 1) 1)"],
	["(and probeAgain readFailure)", "readFailure"],
	["(ite postFailure 2", "(ite false 2"],
	["(= (- left 1)", "(= left"],
] as const)
	strictEqual(check(allReplay.replace(from, to)).split("\n")[0], "sat", from);
console.log(
	"Mandatory group replay preserves every eligibility read, posting and early exit in countdown order",
);

const visitImports =
	parse(`import { deepStrictEqual,ok,strictEqual } from "node:assert/strict";
import { CueConstraintError } from "../dist/_generated/cue/cue.js";
import { compareDecimal } from "../dist/decimal.js";
import type {CommercialPlan,CommercialRequest,optimizeCommercialPlan,} from "../dist/index.js";
import {journal} from "../dist/journal.js";
import {observations} from "../dist/measurement.js";
import {amount} from "../dist/rates.js";
import {assess,type ScenarioResult,signed} from "../dist/risk.js";
import {historyIndex} from "./history-index.mts";
import {problem} from "./terms.mts";`);
for (const [i, item] of visitImports.statements.entries()) {
	const imported = replayFile.statements[i];
	ok(imported);
	bind(item, imported, new Map());
}
strictEqual(
	replayFile.statements.filter(ts.isImportDeclaration).length,
	visitImports.statements.length,
);
const visitProgram = replayFile.statements.find(
	(s) => ts.isFunctionDeclaration(s) && s.name?.text === "replayVisits",
);
ok(visitProgram && ts.isFunctionDeclaration(visitProgram) && visitProgram.body);
const visitBody = visitProgram.body.statements;
const prepare = parse(`const extend=historyIndex();
const frames=r.scenarios.map((s)=>{
 let prefix=0n;
 return observations(s,r.measurements??[]).map((frame)=>{
 prefix=extend(prefix,frame.signal);
 return {...frame,prefix};
 });
});
const shortcut=r.plans.map((plan)=>collapsed(r,plan));
const selection=replaySelection(r);`);
for (const [i, part] of prepare.statements.entries()) {
	const statement = visitBody[i];
	ok(statement);
	bind(part, statement, new Map());
}
ok(visitBody[4] && ts.isTypeAliasDeclaration(visitBody[4]));
const firstBranch = visitBody[5];
ok(firstBranch && ts.isVariableStatement(firstBranch));
strictEqual(
	firstBranch.declarationList.declarations[0]?.name.getText(),
	"root",
);
const keyPattern = parse(`const key = \`\${frame.prefix}:\${groupIndex}\`;`)
	.statements[0];
const keyStatement = groupStatements[1];
ok(keyPattern && keyStatement);
bind(keyPattern, keyStatement, new Map());
const runLeaf = visitBody.find(
	(s) => ts.isFunctionDeclaration(s) && s.name?.text === "leaf",
);
const leafPattern = parse(`function leaf(){
 const id=select(r.plans.length);
 const plan=r.plans[id];ok(plan);
 const outcomes:ScenarioResult[]=[];
 const decisions=new Map<string,number>();
 for(const [position,path] of frames.entries()){
 const book=journal(plan,r.currency);
 for(const frame of path){
 book.begin(frame.at,frame.measured);
 for(const [groupIndex,group] of plan.decisions.entries())${groups.statement.getText()}
 if($replayClose)return;
 }
 if($replayEnd)return;
 const market=r.scenarios[$lookup_market];ok(market);
 outcomes.push({id:market.id,probabilityBps:market.probabilityBps,...book.finish(r.outcome),});
 }
 selection.record(plan.id,outcomes);
}`).statements[0];
ok(runLeaf && leafPattern);
bind(leafPattern, runLeaf, exitGuards);
takeLookups(exitGuards);
atoms.set("ok", "succeeded");
atoms.set("book.close()", "closed");
atoms.set("book.matches(plan.closing)", "matches");
const leafFlow = read("ReplayFlow.smt2").replace(
	/@(\w+)/g,
	(_, key: string) => {
		const node = exitGuards.get(`$${key}`);
		ok(node, key);
		exitGuards.delete(`$${key}`);
		return emit(node);
	},
);
strictEqual(exitGuards.size, 0);
strictEqual(check(leafFlow), "unsat" + "\nsat".repeat(7));
for (const [from, to] of [
	["(not succeeded)", "succeeded"],
	["(not closed)", "closed"],
	["(not matches)", "matches"],
	["(and appendNow finalScenario)", "appendNow"],
	[
		"(store results position receipt)",
		"(store results (+ position 1) receipt)",
	],
	["(and (= replay 6) (= failedAt 5))", "false"],
	["(not finalFrame) 2", "(not finalFrame) 1"],
	["(ite (= failedAt 4) 6", "(ite (= failedAt 4) 0"],
] as const)
	strictEqual(check(leafFlow.replace(from, to)).split("\n")[0], "sat", from);
console.log(
	"Commercial leaf replay preserves ordered scenario outcomes, first failures and assessment reachability",
);

const replayInclude = cacheTerms.get("$replayInclude");
ok(replayInclude);
const membership =
	decision.slice(0, decision.indexOf("(check-sat)")) +
	read("DecisionMembership.smt2").replace(
		"@replayInclude",
		emit(replayInclude),
	);
strictEqual(check(membership), "unsat\nsat\nsat\nsat");
for (const [from, to] of [
	["replayAppend () Bool eligible", "replayAppend () Bool true"],
	[
		"(store replayList replaySize cursor)",
		"(store replayList replaySize rule)",
	],
	["(store filtered available cursor)", "(store filtered cursor cursor)"],
	["(or matched (and replayAppend", "(or false (and replayAppend"],
	["(ite matched first", "(ite matched replaySize"],
	["(+ replaySize 1)", "replaySize"],
] as const)
	strictEqual(check(membership.replace(from, to)).split("\n")[0], "sat", from);
console.log(
	"Ordered eligibility scans agree on every position, including membership of cached rules",
);

const admissionVerifier = parse(read("commercial-admission.mts"));
const certify = admissionVerifier.statements.find(
	(s) => ts.isFunctionDeclaration(s) && s.name?.text === "certifyAdmission",
);
ok(certify && ts.isFunctionDeclaration(certify) && certify.body);
const validation = certify.body.statements
	.filter(ts.isForOfStatement)
	.find((n) => n.expression.getText() === "r.plans");
const planPattern = parse(`for(const plan of r.plans){
 const seen = new Set<string>();
 const repeated=plan.decisions.some((group)=>group.rules.some((rule)=>{
 if($encountered)return true;
 seen.add(rule.id);
 return false;
 }),);
 reject("duplicate commercial identifier",String(repeated));
 unique((plan.tariffs??[]).map((rate)=>rate.dimension));
 for(const group of plan.decisions){
 for(const rule of group.rules){
 reject("empty pricing window",$empty,);
 reject("invalid repeating window",$window,);
 }
 }
}`).statements[0];
ok(validation && planPattern);
const planTerms = new Map<string, ts.Node>();
bind(planPattern, validation, planTerms);
const encountered = planTerms.get("$encountered");
ok(encountered);
atoms.set("seen.has(rule.id)", "duplicate");
const groupProof = read("GroupAdmission.smt2")
	.replace("@runtime", emit(duplicateRule))
	.replace("@certificate", emit(encountered))
	.replace("@first", firstFailure("prior", "bad", "failure"));
strictEqual(check(groupProof), "unsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["runtime () Bool duplicate", "runtime () Bool false"],
	["certificate () Bool duplicate", "certificate () Bool true"],
	["(store seen key true)", "(store seen probe true)"],
	["(+ completed width)", "width"],
	["(ite boundary 0", "(ite boundary 1"],
	["(first 0 certificate 1)", "(first 0 certificate 2)"],
	["(ite (= prior 0) failure prior)", "failure"],
] as const)
	strictEqual(check(groupProof.replace(from, to)).split("\n")[0], "sat", from);
console.log(
	"Nested rule admission preserves duplicate detection and window order without a combined array index",
);

const activeFunction = parse(read("../dist/funding.js")).statements.find(
	(n) => ts.isFunctionDeclaration(n) && n.name?.text === "active",
);
const activePattern = parse(`export function active(window,at){
 const start=window.starts??0;
 const end=window.expires??Infinity;
 if($range)throw new RangeError("empty pricing window");
 return start<=at&&at<end;
}`).statements[0];
ok(activeFunction && activePattern);
bind(activePattern, activeFunction, planTerms);
const windowPattern = parse("any([String($missing,),$tooLong,]);")
	.statements[0];
const repeating = planTerms.get("$window");
ok(windowPattern && ts.isExpressionStatement(windowPattern) && repeating);
bind(windowPattern.expression, repeating, planTerms);
const fieldsByName = new Map([
	["rule.expires ?? 4294967296", "(ite presentEnd end 4294967296)"],
	["rule.starts ?? 0", "(ite presentStart start 0)"],
	["rule.cycleSeconds ?? 0", "length"],
	["rule.activeSeconds ?? 0", "active"],
]);
function interpolateWindow(key: string) {
	const expression = planTerms.get(key);
	ok(expression && ts.isTemplateExpression(expression));
	return (
		expression.head.text +
		expression.templateSpans
			.map(({ expression, literal }) => {
				const term = fieldsByName.get(expression.getText());
				ok(term, expression.getText());
				return term + literal.text;
			})
			.join("")
	);
}
atoms.set("start", "start");
atoms.set("end", "end");
atoms.set("rule.cycleSeconds === undefined", "(not cycle)");
atoms.set("rule.activeSeconds === undefined", "(not duration)");
const badRange = planTerms.get("$range"),
	missingPart = planTerms.get("$missing");
ok(badRange && missingPart && runtimeWindow);
const periods = read("RuleWindows.smt2")
	.replace("@range", emit(badRange))
	.replace("@cycle", emit(runtimeWindow))
	.replace("@certificateRange", interpolateWindow("$empty"))
	.replace(
		"@certificateCycle",
		any([emit(missingPart), interpolateWindow("$tooLong")]),
	)
	.replace("@first", firstFailure("prior", "bad", "failure"));
strictEqual(check(periods), `unsat${"\nsat".repeat(6)}`);
for (const [from, to] of [
	["4294967296", "4294967295"],
	["(<= end start)", "(< end start)"],
	["(ite presentStart start 0)", "start"],
	["(> active length)", "(>= active length)"],
	["(distinct (not cycle) (not duration))", "false"],
	["(first prior invalidRange 1)", "(first prior invalidRange 2)"],
	["(ite (= prior 0) failure prior)", "failure"],
] as const)
	strictEqual(check(periods.replace(from, to)).split("\n")[0], "sat", from);
console.log(
	"Every uint32 rule range and repeating window agrees with its emitted rejection certificate",
);

const requestSchema = read("../data-models/calculator.cue")
	.split("#CommercialRequest: {")[1]
	?.split("\n}")[0];
ok(requestSchema);
for (const [field, type] of [
	["plans", "CommercialPlan"],
	["scenarios", "MarketScenario"],
] as const) {
	ok(
		requestSchema
			.split("\n")
			.some(
				(line) => line.replace(/\s/g, "") === `${field}:[#${type},...#${type}]`,
			),
	);
}
const limit = requestSchema.match(/limit:\s*uint32 & >0 & <=([0-9]+)/)?.[1];
ok(limit);
const lookups = new Map<string, string>([
	["choose(request.plans.length)", "digit"],
	["i", "row"],
	["position", "row"],
	["index", "candidate"],
	["0", "0"],
]);
const lookupProof = read("CommercialLookup.smt2")
	.replace("@limit", limit)
	.replace(/@(\w+)/g, (_, id: string) => {
		const node = accesses.get(`$lookup_${id}`);
		ok(node, id);
		const term = lookups.get(node.getText());
		ok(term, node.getText());
		accesses.delete(`$lookup_${id}`);
		return term;
	});
strictEqual(accesses.size, 0);
strictEqual(check(lookupProof), "unsat\nsat\nsat\nsat");
for (const [from, to] of [
	["plan () Int digit", "plan () Int (+ digit 1)"],
	["path () Int row", "path () Int (- row 1)"],
	["market () Int row", "market () Int 0"],
	["dispatch () Int candidate", "dispatch () Int rules"],
	["worst () Int 0", "worst () Int 1"],
	["(store available selected cursor)", "(store available selected rules)"],
	["(< visits 1000000)", "(<= visits cap)"],
] as const)
	strictEqual(check(lookupProof.replace(from, to)).split("\n")[0], "sat", from);
console.log(
	"Plan, path, dispatch and worst outcome lookups stay inside the admitted collection bounds",
);

const meterCode = parse(
	ts.transpileModule(read("scenario.mts"), {
		compilerOptions: {
			target: ts.ScriptTarget.ESNext,
			module: ts.ModuleKind.ESNext,
		},
	}).outputText,
);
const meterFunction = meterCode.statements.find(
	(n) => ts.isFunctionDeclaration(n) && n.name?.text === "measure",
);
ok(
	meterFunction &&
		ts.isFunctionDeclaration(meterFunction) &&
		meterFunction.body,
);
const windowScan = parse(`
const frame=s.frames[finish];
ok(frame);
let start=finish;
const cutoff=frame.at-(m.seconds??1);
while(start>0){
 const prior=s.frames[start-1];
 ok(prior);
 if(prior.at<=cutoff)break;
 start--;
}
const observations=s.frames.slice(start,finish+1).map((f)=>(f.samples??[]).filter((x)=>$keep));
`);
const meterTerms = new Map<string, ts.Node>();
for (const [i, stmt] of windowScan.statements.entries()) {
	const actual = meterFunction.body.statements[i];
	ok(actual);
	bind(stmt, actual, meterTerms);
}
const keep = meterTerms.get("$keep");
ok(keep && ts.isBinaryExpression(keep));
strictEqual(keep.left.getText(), "x.name");
strictEqual(keep.right.getText(), "m.source");
strictEqual(keep.operatorToken.getText(), "===");
const sourceProjection = read("MeterProjection.smt2")
	.replace("@freshBatch", "(or (not existsBatch) (distinct stamp at))")
	.replace("@keep", "(= name source)");
strictEqual(check(sourceProjection), "unsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(= name source)", "true"],
	["(store receipt count value)", "(store receipt local value)"],
	["(store receipt count value)", "(store receipt count probe)"],
	["(+ local (ite keep 1 0))", "(+ local 1)"],
	["(distinct stamp at)", "(= stamp at)"],
	["(and retained fresh)", "retained"],
] as const)
	strictEqual(
		check(sourceProjection.replace(from, to)).split("\n")[0],
		"sat",
		from,
	);
console.log(
	"Per-frame source projection preserves ordered observations without a combined sample array",
);
const replayScore = visitProgram
	.getSourceFile()
	.statements.find(
		(n) => ts.isFunctionDeclaration(n) && n.name?.text === "replaySelection",
	);
ok(replayScore && ts.isFunctionDeclaration(replayScore) && replayScore.body);
const selectionCode = parse(
	ts.transpileModule(replayScore.getText(), {
		compilerOptions: {
			module: ts.ModuleKind.ESNext,
			target: ts.ScriptTarget.ESNext,
		},
	}).outputText,
);
const selectionPattern = parse(`function replaySelection(r){
const plans=new Map();
let winner;
function earlier(best,next){
if(!best)return next;
return $improves ? next : best;
}
function record(plan,outcomes){
const score=assess(r,outcomes);
if(!score)return;
const item={numerator:score.cost,weight:r.objective==="unit"?score.units:1n,report:{plan,outcomes,risk:score.risk},};
plans.set(plan,earlier(plans.get(plan),item));
winner=earlier(winner,item);
}
function confirm(report){
if(report.status==="incomplete")return;
if(report.status!=="optimal"){strictEqual(winner,undefined);return;}
deepStrictEqual(report.choice,winner?.report,"wrong first optimal visit");
for(const [index,plan] of r.plans.entries()){
deepStrictEqual(report.comparisons[index],plans.get(plan.id)?.report??{plan:plan.id,status:"infeasible"},"wrong first optimal plan visit");
}
}
return {record,confirm};
}`);
const selectionHoles = new Map<string, ts.Node>();
const chosenPattern = selectionPattern.statements[0],
	actualSelection = selectionCode.statements.find(ts.isFunctionDeclaration);
ok(chosenPattern && actualSelection);
bind(chosenPattern, actualSelection, selectionHoles);
const improvement = selectionHoles.get("$improves");
ok(improvement);
for (const [id, name] of [
	["next", "a"],
	["best", "b"],
] as const) {
	for (const field of ["weight", "numerator"])
		atoms.set(`${id}.${field}`, `(${field} ${name})`);
}
const replayChoice =
	scoredOrder +
	read("ReplaySelection.smt2").replace("@better", emit(improvement));
strictEqual(check(replayChoice), "unsat\nsat\nsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["admittedChoice () Bool feasible", "admittedChoice () Bool scored"],
	["(=> priorWinner (eligibleScore b))", "true"],
	["better () Bool (<", "better () Bool (<="],
	["(weight b)", "(weight a)"],
	["(and same admittedChoice (or (not priorWinner) better))", "better"],
	["(ite write newVisit oldVisit)", "newVisit"],
] as const)
	strictEqual(
		check(replayChoice.replace(from, to)).split("\n")[0],
		"sat",
		from,
	);
console.log(
	"First feasible optimal receipt is retained globally and within every plan, including signed unit ties",
);
const gridDeclaration = parse("const clock=r.scenarios[0].frames;")
	.statements[0];
const gridSource = certify.body.statements.find(
	(n) =>
		ts.isVariableStatement(n) &&
		n.declarationList.declarations[0]?.name.getText() === "clock",
);
ok(gridDeclaration && gridSource);
bind(gridDeclaration, gridSource, new Map());
const clocks = certify.body.statements
	.filter(ts.isForOfStatement)
	.find((n) => n.expression.getText() === "r.scenarios");
const clockPattern = parse(`for(const s of r.scenarios){
reject("scenarios require a common decision clock",String($otherWidth || !clock.every((tick,i)=>$same),),);
}`).statements[0];
ok(clocks && clockPattern);
const clockTerms = new Map<string, ts.Node>();
bind(clockPattern, clocks, clockTerms);
const otherWidth = clockTerms.get("$otherWidth"),
	sameTime = clockTerms.get("$same");
ok(otherWidth && sameTime);
atoms.set("clock.length", "width");
atoms.set("s.frames.length", "frames");
atoms.set("tick.at", "required");
atoms.set("s.frames[i]?.at", "actual");
const clockProof = read("ClockAlignment.smt2")
	.replace("@width", clockWidth)
	.replace("@differentTime", clockChange)
	.replace("@same", emit(sameTime))
	.replace("@otherWidth", emit(otherWidth))
	.replace("@fresh", emit(fresh));
strictEqual(check(clockProof), "unsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(distinct width frames)", "false"],
	["(= required actual)", "true"],
	["(and agree ", "(and true "],
	["(+ nodes 1)", "nodes"],
	["(ite known nodes", "(ite known 0"],
	["(* prior width) i", "(* prior width) (+ i 1)"],
] as const)
	strictEqual(check(clockProof.replace(from, to)).split("\n")[0], "sat", from);
const scenarioFn = meterCode.statements.find(
	(n) => ts.isFunctionDeclaration(n) && n.name?.text === "scenario",
);
ok(scenarioFn && ts.isFunctionDeclaration(scenarioFn) && scenarioFn.body);
const flowPattern = parse(`
function add(table,key,value){table.set(key,p.term(sum([table.get(key)??"0.0",value])));}
let prefix=0n;
for(const [position,frame] of s.frames.entries()){
 at=frame.at;
 line.clear();
 subtotal="0.0";
 prefix=p.extendHistory(prefix,frame.signal??null);
 for(const m of request.measurements??[]){
 const value=readings?.[position]?.get(m.id);ok(value);meters.set(m.id,value);
 }
 for(const [j,group] of plan.decisions.entries()){
 const key=\`\${prefix}:\${j}\`;
 const pick=group.mode==="all"?undefined:p.choice(key,group.mode==="one"?0:-1,group.rules.length-1);
 const entry=pick?group.rules.map((rule)=>active(rule)?eligible(rule,"true"):"false"):[];
 for(const [k,rule] of group.rules.entries()){
 const width=rule.repeat??1;
 const times=pick&&width>1?p.choice(\`\${key}/\${k}\`,1,width):"1";
 if(!active(rule)){
 if(pick)p.requireTerm(\`(distinct \${pick} \${k})\`);
 continue;
 }
 for(let i=0;i<width;i++){
 const run=pick?p.term(chosenIteration(pick,String(k),times,String(i)),"Bool"):eligible(rule,"true");
 if(pick)p.requireTerm(requiresEligibility(run,entry[k]??"false",i===0?"false":eligible(rule,run),String(i===0)));
 for(const posting of rule.postings??[]){
 const kind=posting.kind,account=posting.account,lifetime=posting.lifetime;
 const {amount,delta}=assess(posting.value,run);
 const source=posting.currency??request.currency;
 const fx=read(posting.exchange??"1",run);
 const monetary=kind==="charge"||kind==="refund";
 const reverse=kind==="charge"?reverses(delta,amount):"false";
 const size=choose(reverse,\`(- \${amount})\`,amount);
 const flow=p.term(signedFlow(amount,fx,kind==="refund"));
 p.requireTerm(implies(run,all(String((lifetime===undefined||kind==="credit")&&(monetary||(!posting.currency&&!posting.exchange))&&(source!==request.currency)===!!posting.exchange),\`(> \${fx} 0)\`,kind==="set"?"true":\`(>= \${size} 0)\`)));
 const slot=index;
 traces=append(traces,(o)=>{
 let n=0n;
 let matched="false";
 for(const e of journalEntries(o.entries)){
 if(e.account===account&&e.at===frame.at&&e.rule===rule.id&&e.currency===(monetary?source:undefined)){
 const same=all(equal(slot,String(n)),choose(reverse,String(e.kind==="refund"),String(e.kind===kind)),equal(size,decimal(e.amount)),monetary?equal(flow,decimal(e.converted??"")):String(e.converted===undefined));
 matched=p.term(any([matched,same]),"Bool");
 }
 n++;
 }
 return implies(run,matched);
 });
 index=p.term(sum([index,choose(run,"1")]));
 if(monetary){
 const change=p.bounded(choose(run,flow));
 cash=p.bounded(sum([cash,change]));
 subtotal=p.bounded(sum([subtotal,change]));
 add(paid,account,change);add(line,account,change);
 }else if(kind==="credit"){
 lots=append(lots,{asset:account,left:p.term(choose(run,amount)),exists:run,expires:lifetime?at+lifetime:unboundedExpiry,});
 }else if(kind==="set"){
 vars.set(account,p.term(choose(run,amount,vars.get(account)??"0.0")));
 defined.set(account,p.term(any([defined.get(account)??"false",run]),"Bool"));
 }else{
 let due=p.term(choose(run,amount));
 for(const lot of records(lots,(a,b)=>(a.expires??unboundedExpiry)-(b.expires??unboundedExpiry))){
 if(lot.asset!==account||!windowAt(lot,at))continue;
 const difference=p.term(debitDifference(lot.left,due));
 lot.left=p.term(debitRemainder(difference));
 due=p.term(debitShortfall(difference));
 }
 p.requireTerm(equal(due,"0"));
 }
 }
 add(counts,rule.id,choose(run,"1"));
 }
 }
 }
 exposure=p.term(framePeak(exposure,cash));
 p.requireTerm(matches(plan.requirements));
}
p.requireTerm(matches(plan.closing));
const units=read(request.outcome??"0","true");
p.requireTerm(\`(>= \${units} 0)\`);
function witness(o) {
let length=0n;
for(const _ of journalEntries(o.entries))length++;
let evidence="true";
for(const check of records(traces))evidence=p.term(all(evidence,check(o)),"Bool");
const names=new Set();
for(const lot of records(lots))names.add(lot.asset);
const assets=Array.from(names);
return all(String(o.id===s.id&&o.probabilityBps===s.probabilityBps&&o.currency===request.currency),equal(cash,decimal(o.cash)),equal(exposure,decimal(o.exposure)),equal(units,decimal(o.units)),equal(index,String(length)),recordMatches(vars,o.variables,defined),recordMatches(counts,o.counts,new Map(Array.from(counts,([k,v])=>[k,\`(> \${v} 0)\`]))),recordMatches(new Map(assets.map((k)=>[k,balance(k)])),o.remaining,new Map(assets.map((k)=>[k,present(k)]))),evidence);
}
return {cash,exposure,units,weight:decimal(s.probabilityBps),witness};
`);
const bodyStatements = scenarioFn.body.statements;
const beginFlow = bodyStatements.findIndex(
	(n) => ts.isFunctionDeclaration(n) && n.name?.text === "add",
);
ok(beginFlow >= 0);
for (const [i, statement] of flowPattern.statements.entries()) {
	const actual = bodyStatements[beginFlow + i];
	ok(actual);
	bind(statement, actual, new Map());
}
const indexTerm = mapping.get("index");
ok(indexTerm);
const traceProof = read("ReceiptReplay.smt2")
	.replace(
		"@body",
		all(
			equal("slot", "n"),
			choose("reverse", "seenRefund", "seenKind"),
			"seenAmount",
			choose("monetary", "converted", "omitted"),
		),
	)
	.replace("@update", any(["matched", "body"]))
	.replace("@guard", implies("run", "matched"))
	.replace("@index", indexTerm)
	.replace("@accumulated", all("prior", implies("run", "matched")))
	.replace("@complete", all(equal("nextIndex", "length"), "evidence"));
strictEqual(check(traceProof), "unsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(and true prior", "(and true true"],
	["(= nextIndex length) evidence", "true evidence"],
	["(= slot n)", "true"],
	["(ite reverse seenRefund seenKind)", "seenKind"],
	["(ite monetary converted omitted)", "converted"],
	["seenAmount (ite monetary", "true (ite monetary"],
	["(or false matched body)", "body"],
	["(=> run matched)", "matched"],
	["(ite run 1 0.0)", "1"],
	["(store coverage entryCount true)", "coverage"],
] as const)
	strictEqual(check(traceProof.replace(from, to)).split("\n")[0], "sat", from);
const replayScores = parse(read("verify-commercial.mts")).statements.find(
	(n) => ts.isFunctionDeclaration(n) && n.name?.text === "scores",
);
const scoreGrammar =
	parse(`function scores(p:Solver,r:CommercialRequest,d:Distribution){
 const mass=decimal(10000-(r.confidenceBps??9500));
 const weighted=(key:"cash"|"units")=>p.term(sum(d.map((o)=>\`(* \${o[key]} \${o.weight})\`)));
 const expected=weighted("cash"),units=weighted("units");
 const breach=p.term(sum(d.map((o)=>r.budget===undefined?"0":choose(\`(> \${o.exposure} \${decimal(r.budget)})\`,o.weight),),),);
 const percentile=p.fresh("Real");
 const portions=d.map((o)=>tailPortion(o.cash,o.weight,percentile));
 const strict=p.term(sum(portions.map((x)=>x.high)));
 const inclusive=p.term(sum(portions.map((x)=>x.covered)));
 p.requireTerm(tailThreshold(strict,inclusive,mass));
 const tail=p.term(tailTotal(percentile,mass,sum(portions.map((x)=>x.difference))),);
 const worst=d.map((o)=>o.cash).reduce((a,b)=>p.term(\`(larger \${a} \${b})\`));
 return {worst,expected,breach,units,mass,tail,percentile,unit:p.term(choose(\`(> \${units} 0)\`,\`(/ \${expected} \${units})\`)),};
}`).statements[0];
ok(replayScores && scoreGrammar);
bind(scoreGrammar, replayScores, new Map());
const portions = tailPortion("x", "prob", "pivot");
const riskPrefix = risk.split("(assert (and (<= 1 confidence")[0];
ok(riskPrefix?.includes("(define-fun competitor"));
const scoreReplay =
	riskPrefix +
	read("ScoreReplay.smt2")
		.replace("@boundary", tailThreshold("high", "covered", "mass"))
		.replace("@high", portions.high)
		.replace("@covered", portions.covered)
		.replace("@difference", portions.difference)
		.replace("@total", tailTotal("pivot", "taken", "premium"))
		.replace("@mean", sum(["mean", "(* x prob)"]))
		.replace("@units", sum(["units", "(* value prob)"]))
		.replace(
			"@breach",
			sum([
				"violations",
				choose("budgeted", choose("(> exposure budget)", "prob")),
			]),
		);
strictEqual(check(scoreReplay), "unsat\nsat\nsat\nsat");
for (const [from, to] of [
	[share, "0"],
	["replace () Bool " + riskTerm("percentile"), "replace () Bool false"],
	[portions.difference, "0.0"],
	["(* value prob)", "value"],
	["(* x prob)", "x"],
	["(> exposure budget)", "false"],
	["(larger worst x)", "x"],
	["(= threshold pivot)", "true"],
	["(<= high mass)", "true"],
] as const)
	strictEqual(check(scoreReplay.replace(from, to)).split("\n")[0], "sat", from);
console.log(
	"Compiled risk accumulation and certificate scores agree at every normalized distribution boundary",
);
const unitPower = 10n ** 512n;
let stripped = "(to_int scaled)";
const stages: string[] = [];
for (let width = 256; width >= 1; width /= 2) {
	const factor = 10n ** BigInt(width);
	const name = "z" + width;
	stages.push(`(let ((${name} ${removeBlock(stripped, String(factor))})) `);
	stripped = name;
}
for (let scale = 1; scale <= 512; scale++) {
	let zeros = 512 - scale;
	let padding = 10n ** BigInt(zeros);
	for (let width = 256; width >= 1; width /= 2) {
		ok(zeros >= 0 && zeros < 2 * width);
		const block = 10n ** BigInt(width);
		if (zeros >= width) {
			zeros -= width;
			strictEqual(padding % block, 0n);
			padding /= block;
		} else strictEqual(block % (10n * padding), 0n);
	}
	strictEqual(zeros, 0);
	strictEqual(padding, 1n);
}
const reduction = stages.join("") + stripped + ")".repeat(stages.length);
const matchPrecision =
	/^\s*\(define-fun commercialPrecision \(\(x Real\)\) Bool\s+\(let \(\(m (.+)\)\)\n([\s\S]*)$/.exec(
		precisionPredicate,
	);
const predicateBody = matchPrecision?.[2];
const magnitude = matchPrecision?.[1];
ok(magnitude);
ok(predicateBody);
ok(predicateBody.includes(reduction));
const predicate = predicateBody
	.trim()
	.slice(0, -2)
	.replace(reduction, "normalized");
const replay = read("PrecisionReplay.smt2")
	.replace("@guard", emit(overflow))
	.replace("@limit", String(bound))
	.replaceAll("@unit", String(unitPower))
	.replace("@magnitude", magnitude)
	.replace("@predicate", predicate);
strictEqual(
	check(replay),
	"unsat\nunsat\nunsat\nunsat\nunsat\nsat\nsat\nsat\nsat",
);
for (const [from, to, slot] of [
	["(is_int scaled)", "true", 3],
	["(is_int m)", "false", 1],
	["(< normalized", "(< 0", 2],
	["(= normalized absolute)", "true", 2],
	["(distinct (mod absolute 10) 0)", "true", 0],
] as const) {
	const mutant =
		slot < 1 || from.startsWith("(=")
			? replay.replace(from, to)
			: replay.replace(predicate, predicate.replace(from, to));
	strictEqual(
		check(mutant).split("\n")[slot === 0 ? 0 : slot + 1],
		"sat",
		from,
	);
}
console.log(
	"Normalized signed decimal admission agrees with the certificate across integer, fractional and overprecision values",
);
