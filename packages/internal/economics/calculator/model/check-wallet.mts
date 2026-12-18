import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { bind, parse } from "./bind.mts";
import { adjustmentTerm } from "./check-interpreter.mts";
import { kernelTerms } from "./check-kernel.mts";
import {
	adjustedInvoice,
	all,
	arithmetic,
	invoiceBand,
	packageInvoice,
	recordMatches,
	sum,
} from "./terms.mts";
import { stageCount, stageFee, stageReward } from "./verify-comparison.mts";

const read = (file: string) =>
	readFileSync(new URL(file, import.meta.url), "utf8");
const holes = new Map<string, ts.Node>();
bind(
	parse(`import { addDecimal as add, compareDecimal as cmp, formatDecimal as fmt, maxDecimal, multiplyDecimal, subtractDecimal as sub, DECIMAL_ZERO as zero, } from "./decimal.js";
import { amount } from "./rates.js";
export function active(window, at) {
    const start = window.starts ?? 0;
    const end = window.expires ?? Infinity;
    if ($emptyWindow)
        throw new RangeError("empty pricing window");
    return $window;
}
export function accrue(assets, asset, value) {
    assets.set(asset, $credit);
}
function* formatted(assets) {
 for (const [id, value] of assets) yield [id, fmt(value)];
}
export function amounts(assets) {
 return Object.fromEntries(formatted(assets));
}
function grant(assets, grants, at) {
    for (const g of grants) {
        if ($cashGrant)
            throw new RangeError("cash cannot be issued as a grant");
        if (active(g, at))
            accrue(assets, g.asset, amount(g.amount));
    }
}
function deficitIndex(needed) {
 const root = new Map();
 return (assets) => {
 let node=root;
 for (const [id,n] of needed) {
 const key=fmt($deficit);
 let child=node.get(key);
 if(!child){
 child=new Map();
 node.set(key,child);
 }
 node=child;
 }
 return node;
 };
}
function merge(left, right) {
    const sum = new Map(left);
    for (const [id, v] of right)
        accrue(sum, id, v);
    return sum;
}
function validate(bundle) {
    if ($schedule)
        throw new RangeError("invalid bundle schedule");
    let prior = -1;
    for (const stage of bundle.stages) {
        if ($stage)
            throw new RangeError("purchase thresholds must increase");
        prior = stage.after;
    }
}
export function fund(usage, offer, at) {
    const balances = new Map();
    grant(balances, offer.balances ?? [], at);
    const needed = new Map(usage);
    grant(needed, offer.reserves ?? [], at);
    const deficits=deficitIndex(needed);
const funded = deficits(needed);
    const initial = deficits(balances);
    let frontier = new Map([
        [initial, { cash: zero, assets: balances, purchases: [] }],
    ]);
    let work = 0;
    const ids = new Set();
    for (const bundle of offer.bundles ?? []) {
        if ($duplicateBundle)
            throw new RangeError("duplicate bundle");
        ids.add(bundle.id);
        validate(bundle);
        if (!active(bundle, at))
            continue;
        const next = new Map(frontier);
        const price = amount(bundle.price);
        const rewards = new Map();
        let cash = zero, index = 0;
        let stage = bundle.stages[0];
        const pending = new Map(frontier);
        pending.delete($excluded);
        for (let count = 1; pending.size && count <= $limit; count++) {
            work += pending.size;
            if ($pendingLimit)
                return { status: "incomplete" };
            while ($upcoming <=
                $history) {
                const change = bundle.stages[++index];
                if (change)
                    stage = change;
            }
            work += stage.rewards.length;
            if ($rewardLimit)
                return { status: "incomplete" };
            cash = add(cash, multiplyDecimal(price, {
                coefficient: BigInt($discount),
                scale: $scale,
            }));
            grant(rewards, stage.rewards, at);
            const purchase = {
                id: bundle.id,
                count,
                cash: fmt(cash),
                rewards: amounts(rewards),
            };
            for (const [key, wallet] of pending) {
                const assets = merge(wallet.assets, rewards);
                const state = deficits(assets);
                if ($finished)
                    pending.delete($deleted);
                const cost = $cost;
                const best = next.get(state);
                if ($missing || $replace)
                    next.set(state, {
                        cash: cost,
                        assets,
                        purchases: [...wallet.purchases, purchase],
                    });
            }
        }
        frontier = next;
    }
    const best = frontier.get(funded);
    if (!best)
        return { status: "insufficient-credits" };
    const remaining = new Map(best.assets);
    for (const [id, value] of usage)
        remaining.set(id, $balance);
    return {
        status: "funded",
        cash: best.cash,
        purchases: best.purchases,
        remaining: amounts(remaining),
    };
}
`),
	parse(read("../dist/funding.js")),
	holes,
);
bind(
	parse(`import { addDecimal, compareDecimal, divideDecimal, maxDecimal, minDecimal, multiplyDecimal, parseDecimal, roundDecimalToMultiple, subtractDecimal, DECIMAL_ZERO as zero, } from "./decimal.js";
import { inBand } from "./kernel.js";
export function amount(text) {
    const parsed = parseDecimal(text);
    if (!parsed || parsed.coefficient < 0n)
        throw new RangeError("invalid nonnegative amount");
    return parsed;
}
export function packageCost(quantity, size, price, mode) {
    const rounded = roundDecimalToMultiple(quantity, size, mode);
    if (!rounded)
        return undefined;
    const packages = divideDecimal(rounded, size);
    return packages && multiplyDecimal(packages, price);
}
export function bandCost(mode, quantity, from, to, flat, unit) {
    if (mode === "volume") {
        if (!inBand(BigInt(compareDecimal(quantity, from)), to ? BigInt(compareDecimal(quantity, to)) : -1n))
            return undefined;
        return $volume;
    }
    const upper = to ? $upper : quantity;
    const covered = $span;
    return covered.coefficient === 0n
        ? zero
        : $graduated;
}
function unitPrice(price, per) {
    let numerator = price.coefficient * $base ** BigInt(per.scale);
    let scale = price.scale;
    let remainder = numerator % per.coefficient;
    while (remainder !== 0n && scale < $precision) {
        numerator *= $extend;
        scale++;
        remainder = numerator % per.coefficient;
    }
    const unit = { coefficient: numerator / per.coefficient, scale };
    if (compareDecimal(multiplyDecimal(unit, per), price) !== 0)
        throw new RangeError("unit price needs an exact decimal representation");
    return unit;
}
export function incrementalRate(rate, quantity) {
    const before = amount(rate.baseline);
    const after = $after;
    const per = amount(rate.per);
    const bands = rate.bands.map((b) => ({
        from: amount(b.from),
        flat: amount(b.flat),
        price: amount(b.price),
    }));
    if ($basis)
        throw new RangeError("expected positive rate basis and first band at zero");
    if ($packageMode) {
        const band = bands[0];
        if ($single)
            throw new RangeError("package requires a single price");
        const start = packageCost(before, per, band.price, "ceil");
        const end = packageCost(after, per, band.price, "ceil");
        if (!start || !end)
            throw new RangeError("invalid package size");
        return $delta;
    }
    let result = zero;
    for (const [i, band] of bands.entries()) {
        const to = bands[i + 1]?.from;
        if ($ascending)
            throw new RangeError("bands must be strictly increasing");
        const price = unitPrice(band.price, per);
        const next = bandCost(rate.mode, after, band.from, to, band.flat, price) ?? zero;
        const previous = bandCost(rate.mode, before, band.from, to, band.flat, price) ?? zero;
        result = $accumulate;
    }
    return result;
}
`),
	parse(read("../dist/rates.js")),
	holes,
);
bind(
	parse(`import { parseComparisonRequest } from "./_generated/cue/data_models/parse.js";
import { addDecimal, compareDecimal, formatDecimal, multiplyDecimal, parseDecimal, } from "./decimal.js";
import { accrue, active, amounts, fund } from "./funding.js";
import { adjust as applyAdjustment } from "./interpreter.js";
import { amount, incrementalRate } from "./rates.js";
import { convertUnits } from "./settlement.js";
function adjust(value, steps, usage, at) {
    for (const step of steps ?? []) {
        if ($inactive)
            continue;
        if ($withDimension) {
            const measured = usage.get(step.dimension);
            if ($missingCondition)
                throw new RangeError("missing adjustment condition");
            if ($threshold)
                continue;
        }
        else if ($orphan)
            throw new RangeError("threshold requires a dimension");
        const low = amount(step.minimum);
        const high = amount(step.maximum ?? "0");
        if ($inverted)
            throw new RangeError("inverted adjustment limits");
        value = applyAdjustment($factor, false, amount("1"), amount(step.deduction), true, low, step.maximum !== undefined, high);
    }
    return value;
}
function estimate(request, offer, usage) {
    const state = { id: offer.id, currency: offer.currency };
    const rates = new Map(offer.rates.map((r) => [r.dimension, r]));
    if ($rates)
        throw new RangeError("duplicate rate dimension");
    let cash = amount(offer.fixed);
    const assets = new Map();
    const lines = [];
    for (const item of request.usage) {
        const rate = rates.get(item.dimension);
        const converted = rate && convertUnits(item.quantity, item.unit, rate.unit);
        if ($unpriced)
            return {
                ...state,
                status: "unpriced",
                dimension: item.dimension,
            };
        const cost = incrementalRate(rate, amount(converted));
        const delta = adjust(cost, rate.adjustments, usage, request.at);
        if (rate.settlement === "cash")
            cash = $cash;
        else
            accrue(assets, rate.settlement, delta);
        lines.push({
            dimension: item.dimension,
            settlement: rate.settlement,
            amount: formatDecimal(delta),
        });
    }
    if (Array.from(assets.values()).some((v) => $refund))
        return { ...state, status: "credit-refund-unsupported" };
    const funded = fund(assets, offer, request.at);
    if ($notFunded)
        return { ...state, status: funded.status };
    const total = adjust($total, offer.adjustments, usage, request.at);
    return {
        ...state,
        status: "estimated",
        cash: formatDecimal(total),
        usage: amounts(assets),
        remaining: funded.remaining,
        fixed: offer.fixed,
        lines,
        purchases: funded.purchases,
        withinBudget: request.budget === undefined ||
            $budget,
    };
}
export function compareProviders(input) {
    const request = parseComparisonRequest(input);
    const usage = new Map(request.usage.map((item) => [item.dimension, amount(item.quantity)]));
    if ($usage)
        throw new RangeError("aggregate each dimension once");
    if ($offers)
        throw new RangeError("duplicate offer");
    if ($currencies)
        throw new RangeError("incomparable currencies");
    return request.offers
        .map((offer) => estimate(request, offer, usage))
        .sort((a, b) => {
        if (a.status === "estimated" && b.status === "estimated") {
            const cost = $sort;
            if (cost)
                return cost;
        }
        else if ($leftEstimated)
            return $first;
        else if ($rightEstimated)
            return $last;
        return $tie;
    });
}
function signed(value) {
    const decimal = parseDecimal(value);
    if (!decimal)
        throw new RangeError("invalid comparison cost");
    return decimal;
}
`),
	parse(read("../dist/compare.js")),
	holes,
);
const aliases = new Map(
	Object.entries({
		"assets.get(asset) ?? zero": "wallet",
		"assets.get(id) ?? zero": "wallet",
		"remaining.get(id) ?? zero": "wallet",
		"bundle.limit": "cap",
		"bundle.purchased": "bought",
		"stage.discountBps": "bps",
		"wallet.cash": "prior",
		"best.cash": "best",
		"amount(step.threshold)": "threshold",
		"amount(step.factor)": "factor",
		"funded.cash": "funding",
		"amount(request.budget)": "ceiling",
		"signed(a.cash)": "lhs",
		"signed(b.cash)": "rhs",
		zero: "0.0",
	}),
);
const operators = new Map(
	Object.entries({
		add: "+",
		addDecimal: "+",
		sub: "-",
		subtractDecimal: "-",
		multiplyDecimal: "*",
		cmp: "compare",
		compareDecimal: "compare",
		minDecimal: "minimum",
		maxDecimal: "maximum",
		"<": "<",
		"<=": "<=",
		"&&": "and",
		"+": "+",
		"-": "-",
	}),
);
const symbols =
	"start at end wallet value n cap bought count bps prior cash cost best flat quantity unit to upper from covered before result next previous measured threshold factor delta funding total ceiling lhs rhs".split(
		" ",
	);
function emit(n: ts.Node): string {
	const key = n.getText(),
		atom = aliases.get(key);
	if (atom) return atom;
	if (ts.isIdentifier(n) && symbols.includes(key)) return key;
	if (ts.isNumericLiteral(n) && /^\d+$/.test(key)) return key;
	if (ts.isBinaryExpression(n)) {
		const op = operators.get(n.operatorToken.getText());
		ok(op, key);
		return `(${op} ${emit(n.left)} ${emit(n.right)})`;
	}
	ok(ts.isCallExpression(n) && n.arguments.length === 2, key);
	const op = operators.get(n.expression.getText());
	ok(op, key);
	return `(${op} ${n.arguments.map(emit).join(" ")})`;
}
const spec = {
	window: "(not (or (< at start) (>= at end)))",
	credit: "(+ value wallet)",
	deficit: "(ite (>= wallet n) 0.0 (- n wallet))",
	limit: "(- cap bought)",
	history: "(+ bought (- count 1))",
	discount: "(- 10000 bps)",
	cost: "(+ cash prior)",
	replace: "(< cost best)",
	balance: "(- wallet value)",
	volume: "(+ (* unit quantity) flat)",
	upper: "(ite (< to quantity) to quantity)",
	span: "(ite (<= upper from) 0.0 (- upper from))",
	graduated: "(+ (* unit covered) flat)",
	after: "(+ quantity before)",
	delta: "(- end start)",
	accumulate: "(- (+ result next) previous)",
	threshold: "(< measured threshold)",
	factor: "(* factor value)",
	cash: "(+ delta cash)",
	total: "(+ funding cash)",
	budget: "(not (> total ceiling))",
	sort: "(ite (= lhs rhs) 0 (ite (> lhs rhs) 1 (- 1)))",
};
const lines = [
	"(set-logic QF_NRA)",
	"(define-fun compare ((x Real)(y Real)) Real (ite (< x y) (- 1.0) (ite (> x y) 1.0 0.0)))",
	"(define-fun minimum ((x Real)(y Real)) Real (ite (<= x y) x y))",
	"(define-fun maximum ((x Real)(y Real)) Real (ite (>= x y) x y))",
	...symbols.map((x) => `(declare-const ${x} Real)`),
];
const invoiceTerms = new Map<string, string>();
for (const [name, expected] of Object.entries(spec)) {
	const node = holes.get(`$${name}`);
	ok(node, name);
	holes.delete(`$${name}`);
	const term = emit(node);
	invoiceTerms.set(name, term);
	const bool = ["window", "replace", "threshold", "budget"].includes(name);
	lines.push(`(define-fun impl_${name} () ${bool ? "Bool" : "Real"} ${term})
(push)(assert (distinct impl_${name} ${expected}))(check-sat)(pop)
(push)(assert (distinct (${bool ? "not" : "+ 1"} impl_${name}) ${expected}))(check-sat)(pop)`);
}
function captured(name: string) {
	const node = holes.get(`$${name}`);
	ok(node, name);
	holes.delete(`$${name}`);
	return node.getText();
}
function workGuard(name: string, total: string) {
	const raw = captured(name);
	const m = /^work (>|>=) (\d+)$/.exec(raw);
	ok(m, raw);
	return `(${m[1]} ${total} ${m[2]})`;
}
const priority = (name: string) => {
	const code = captured(name);
	ok(code === "1" || code === "-1");
	return code === "1" ? "1.0" : "(- 1.0)";
};
const first = priority("first"),
	last = priority("last");
const inactive = captured("inactive");
strictEqual(inactive, "!active(step, at)");
strictEqual(captured("leftEstimated"), 'a.status === "estimated"');
strictEqual(captured("rightEstimated"), 'b.status === "estimated"');
strictEqual(captured("tie"), "a.id < b.id ? -1 : a.id > b.id ? 1 : 0");

const stage = captured("upcoming");
strictEqual(stage, "(bundle.stages[index + 1]?.after ?? Infinity)");
const scale = captured("scale");
ok(/^\d$/.test(scale));
const missing = captured("missing");
ok(missing === "!best" || missing === "best");
const excluded = captured("excluded");
const finished = captured("finished"),
	deleted = captured("deleted");
ok(finished === "state === funded" || finished === "state !== funded");
ok(deleted === "key" || deleted === "state");
const rowLimit = workGuard("pendingLimit", "(+ work pending)");
const rewardLimit = workGuard("rewardLimit", "(+ work pending rewards)");
const purchase = read("Purchase.smt2").replace(
	"; executable",
	`
(define-fun advanceStage () Bool (and successor (<= thresholdNext impl_history)))
(define-fun replaceWallet () Bool (or ${missing === "!best" ? "(not incumbent)" : "incumbent"} impl_replace))
(define-fun installment () Real (+ soFar (/ (* price impl_discount) ${10 ** Number(scale)}.0)))
(define-fun stop () Bool (or ${rowLimit} ${rewardLimit}))`,
);
function literal(name: string, big: boolean) {
	const text = captured(name);
	ok((big ? /^\d+n$/ : /^\d+$/).test(text), text);
	return big ? text.slice(0, -1) : text;
}
const base = literal("base", true),
	precision = literal("precision", false),
	extend = literal("extend", true);
const admissionTerms = new Map<string, string>();
for (const [name, atoms] of Object.entries({
	duplicateBundle: { "ids.has(bundle.id)": "seen" },
	cashGrant: { "g.asset": "cashAsset", '"cash"': "true" },
	withDimension: { "step.dimension": "hasDimension", undefined: "false" },
	packageMode: { "rate.mode": "packaged", '"package"': "true" },
	emptyWindow: { end: "end", start: "start" },
	schedule: {
		"bundle.purchased": "bought",
		"bundle.limit": "cap",
		"bundle.stages[0].after": "initial",
		"0": "0",
	},
	stage: { "stage.after": "current", prior: "previous" },
	basis: {
		"per.coefficient": "per",
		"bands[0]?.from.coefficient": "first",
		"0n": "0",
	},
	single: {
		"bands.length": "count",
		"1": "1",
		"band.flat.coefficient": "flat",
		"0n": "0",
	},
	ascending: {
		to: "hasNext",
		"compareDecimal(to, band.from)": "order",
		"0": "0",
	},
	missingCondition: {
		"!measured": "(not measured)",
		"step.threshold": "threshold",
		undefined: "false",
	},
	orphan: { "step.threshold": "threshold", undefined: "false" },
	inverted: {
		"step.maximum": "hasMax",
		undefined: "false",
		"compareDecimal(low, high)": "limits",
		"0": "0",
	},
	rates: { "rates.size": "sizeAfter", "offer.rates.length": "(+ length 1)" },
	usage: { "usage.size": "sizeAfter", "request.usage.length": "(+ length 1)" },
	offers: {
		"new Set(request.offers.map((x) => x.id)).size": "sizeAfter",
		"request.offers.length": "(+ length 1)",
	},
	currencies: {
		"new Set(request.offers.map((x) => x.currency)).size": "currenciesAfter",
		"1": "1",
	},
	unpriced: {
		"!rate": "(not rate)",
		converted: "converted",
		undefined: "false",
	},
	refund: { "v.coefficient": "amount", "0n": "0" },
	notFunded: { "funded.status": "funded", '"funded"': "true" },
})) {
	const guard = holes.get(`$${name}`);
	ok(guard, name);
	holes.delete(`$${name}`);
	const operands = new Map<string, string>(Object.entries(atoms));
	function translate(node: ts.Node): string {
		const atom = operands.get(node.getText());
		if (atom) return atom;
		ok(ts.isBinaryExpression(node), node.getText());
		const op = new Map(
			Object.entries({
				"===": "=",
				"!==": "distinct",
				"||": "or",
				"&&": "and",
				"<": "<",
				"<=": "<=",
				">": ">",
				">=": ">=",
			}),
		).get(node.operatorToken.getText());
		ok(op, node.getText());
		return `(${op} ${translate(node.left)} ${translate(node.right)})`;
	}
	admissionTerms.set(name, translate(guard));
}

const refundGuard = admissionTerms.get("refund");
ok(refundGuard);
const offersRejected = admissionTerms.get("offers");
ok(offersRejected);
export const offerIdentity = `(define-fun duplicateOffers ((length Int)(sizeAfter Int)) Bool ${offersRejected})`;
const pairProof = read("OfferCollision.smt2").replace(
	"@identity",
	offerIdentity,
);
const pairCheck = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:15"], {
		input,
		encoding: "utf8",
	}).trim();
strictEqual(pairCheck(pairProof), "sat\nunsat" + "\nsat".repeat(4));
for (const [from, to] of [
	["(store positions incoming length)", "positions"],
	["(>= prior 0)", "(> prior 0)"],
	["(ite seen 0 1)", "1"],
	["(ite existed left prior)", "prior"],
	["(ite existed right length)", "length"],
	["(duplicateOffers length sizeAfter)", "false"],
	["(duplicateOffers length sizeAfter)", "true"],
	["(tracks positions incoming probe length)", "true"],
	["(=> (duplicate probe other length) existed)", "true"],
] as const) {
	ok(pairProof.includes(from), from);
	strictEqual(
		pairCheck(pairProof.replace(from, to)).split("\n")[1],
		"sat",
		from,
	);
}
console.log(
	"The emitted duplicate offer guard rejects exactly when two distinct input positions share an identifier",
);

const activeTerm = invoiceTerms.get("window");
ok(activeTerm);
admissionTerms.set("window", activeTerm);
const grantTerms = new Map(admissionTerms);
grantTerms.set("credit", invoiceTerm("credit"));
for (const [name, witnesses] of [
	["ComparisonAdmission", 5],
	["TariffAdmission", 3],
] as const) {
	const template = read(`${name}.smt2`);
	const used = new Set<string>();
	function checkAdmission(invert?: string) {
		const body = template
			.replace("@identity", offerIdentity)
			.replace(/@(\w+)/g, (_, key: string) => {
				used.add(key);
				const term = admissionTerms.get(key);
				ok(term, key);
				return invert === key ? `(not ${term})` : term;
			});
		return execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:10"], {
			input: body,
			encoding: "utf8",
		}).trim();
	}
	strictEqual(checkAdmission(), `sat\nunsat${"\nsat".repeat(witnesses)}`);
	for (const key of used) {
		strictEqual(checkAdmission(key).split("\n")[1], "sat", key);
	}
	for (const key of used) admissionTerms.delete(key);
	console.log(name, used.size, "emitted guards and negative controls passed");
}
strictEqual(admissionTerms.size, 0);
strictEqual(holes.size, 0);
const laws = read("Wallet.smt2");
const expected = "unsat\nsat\n".repeat(Object.keys(spec).length);
function run(body: string) {
	return execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:40"], {
		input: `${lines.join("\n")}\n${body}`,
		encoding: "utf8",
	}).trim();
}
strictEqual(run(laws), `${expected}sat\nunsat`);
for (const variable of [
	"impl_deficit",
	"impl_history",
	"impl_accumulate",
	"impl_discount",
]) {
	strictEqual(
		run(laws.replace(variable, `(+ 1 ${variable})`)),
		`${expected}sat\nsat`,
	);
}
console.log(
	Object.keys(spec).length,
	"emitted price expressions and wallet dominance obligations passed",
);
strictEqual(run(purchase), `${expected}sat\nunsat\nsat\nsat`);
for (const [from, to] of [
	["(<= thresholdNext impl_history)", "(< thresholdNext impl_history)"],
	["(not incumbent) impl_replace", "false impl_replace"],
	["(* price impl_discount)", "(* price 10000)"],
	["(ite replaceWallet cost best)", "best"],
	["(ite replaceWallet impl_credit oldAssets)", "oldAssets"],
	["(> (+ work pending rewards) 100000)", "false"],
	[
		"(< (- 100000 work pending) rewards)",
		"(<= (- 100000 work pending) rewards)",
	],
	["(<= impl_deficit value)", "(< impl_deficit value)"],
] as const) {
	strictEqual(
		run(purchase.replace(from, to)).slice(expected.length).split("\n")[1],
		"sat",
		from,
	);
}
console.log("Purchase schedule, funding witness and work bound passed");

ok(adjustmentTerm);
const provider = read("Provider.smt2")
	.replace("; adjustment", adjustmentTerm)
	.replaceAll("@first", first)
	.replaceAll("@last", last);
strictEqual(run(provider), `${expected}sat\nunsat\nsat\nsat`);
for (const [from, to] of [
	["(divide false)", "(divide true)"],
	["(hasFloor true)", "(hasFloor false)"],
	["(adjustment impl_factor)", "(adjustment value)"],
	["(not impl_threshold)", "impl_threshold"],
	["(<= funding alternative)", "true"],
	["(ite leftEstimated (- 1.0)", "(ite leftEstimated 1.0"],
	["(>= factor 0)", "true"],
] as const)
	strictEqual(
		run(provider.replace(from, to)).slice(expected.length).split("\n")[1],
		"sat",
		from,
	);
console.log(
	"Funding order, emitted adjustments and provider budget checks compose",
);

function invoiceTerm(name: string) {
	const expression = invoiceTerms.get(name);
	ok(expression, name);
	return expression;
}
export const invoiceKernel = `
(define-fun compare ((x Real)(y Real)) Real (ite (< x y) (- 1.0) (ite (> x y) 1.0 0.0)))
(declare-const ignoredRatio Real)
(define-fun roundedRatio ((a Real)(b Real)) Real ignoredRatio)
(define-fun appendCash ((cash Real)(delta Real)) Real ${invoiceTerm("cash")})
(define-fun fundedTotal ((cash Real)(funding Real)) Real ${invoiceTerm("total")})
(define-fun priceStep ((value Real)(start Real)(end Real)(at Real)(conditional Bool)(measured Real)(threshold Real)(factor Real)(deduction Real)(low Real)(hasCap Bool)(high Real)) Real
 (ite (and ${invoiceTerm("window")} (or (not conditional) (not ${invoiceTerm("threshold")})))
  (let ((gross ${invoiceTerm("factor")})(divide false)(basis 1.0)(hasFloor true)) ${adjustmentTerm})
  value))
(define-fun priceFits ((total Real)(ceiling Real)) Bool ${invoiceTerm("budget")})`;
const fold = `${invoiceKernel}\n${read("InvoiceFold.smt2")}`;
function verifyFold(script: string) {
	return execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
		input: script,
		encoding: "utf8",
	}).trim();
}
strictEqual(verifyFold(fold), "sat\nunsat\nsat\nsat");
for (const [before, after] of [
	["(appendCash cash delta)", "cash"],
	["(fundedTotal running funding)", "running"],
	["(divide false)", "(divide true)"],
	["(not conditional)", "true"],
	["(hasFloor true)", "(hasFloor false)"],
] as const)
	strictEqual(
		verifyFold(fold.replace(before, after)).split("\n")[1],
		"sat",
		before,
	);
console.log(
	"Invoice prefix, funding handoff and ordered adjustment fold proved",
);
function keys(script: string) {
	return execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:10"], {
		input: script,
		encoding: "utf8",
	}).trim();
}
const deficitKeys = read("DeficitKeys.smt2");
strictEqual(
	keys(deficitKeys),
	"unsat\nunsat\nsat\nsat\nsat\nunsat\nsat\nsat\nsat",
);
for (const [from, to] of [
	["(+ size 1)", "size"],
	["(ite known (select links source) fresh)", "fresh"],
	["(store links source id)", "(store links probe id)"],
	["(store links source id)", "(store links source 0)"],
	["(= (parent source) (parent probe))", "true"],
	["(= (amount source) (amount probe))", "true"],
] as const)
	strictEqual(keys(deficitKeys.replace(from, to)).split("\n")[1], "sat", from);
const replay = parse(
	ts.transpileModule(read("funding-work.mts"), {
		compilerOptions: {
			target: ts.ScriptTarget.ESNext,
			module: ts.ModuleKind.ESNext,
		},
	}).outputText,
);
const replayFunction = replay.statements.find(
	(node): node is ts.FunctionDeclaration =>
		ts.isFunctionDeclaration(node) && node.name?.text === "replayWallet",
);
ok(replayFunction?.body);
const fragment = replayFunction.body.statements;
const begin = fragment.findIndex(
	(statement) => statement.getText() === "const extend = historyIndex();",
);
ok(begin >= 0);
bind(
	parse(`const extend=historyIndex();
function reduce(row,credit){
const next=new Map();
for(const [key,value] of row)next.set(key,max(zero,sub(value,credit.get(key)??zero)));
return next;
}
function identity(row){
let key=0n;
for(const value of row.values())key=extend(key,fmt(value));
return key;
}
function unpaid(row){
for(const v of row.values())if(v.coefficient>0n)return true;
return false;
}
const initial=reduce(needs,balances);
const frontier=new Map([[identity(initial),initial]]);`),
	parse(
		fragment
			.slice(begin, begin + 6)
			.map((n) => n.getText())
			.join("\n"),
	),
	new Map(),
);
const writes: ts.CallExpression[] = [];
function collectWrites(node: ts.Node) {
	if (ts.isCallExpression(node) && node.expression.getText() === "frontier.set")
		writes.push(node);
	ts.forEachChild(node, collectWrites);
}
collectWrites(replayFunction);
strictEqual(writes.length, 1);
strictEqual(writes[0]?.getText(), "frontier.set(identity(target), target)");
for (const [from, to] of [
	["(- remaining increment)", "remaining"],
	["(+ balance increment)", "balance"],
	["(or oldUnpaid (> projected 0.0))", "(> projected 0.0)"],
	["(> projected 0.0)", "(>= projected 0.0)"],
] as const)
	strictEqual(keys(deficitKeys.replace(from, to)).split("\n")[5], "sat", from);
console.log(
	"Deficit vector key equality reflects component equality for arbitrary asset counts",
);
const update = purchase
	.split("\n")
	.find((line) => line.startsWith("(define-fun replaceWallet "));
ok(update);
const dictionary = read("FundingMap.smt2").replace("; replace", update);
const mapProof = (body: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:40"], {
		input: ["(set-logic ALL)", ...lines.slice(1), body].join("\n"),
		encoding: "utf8",
	}).trim();
const scan = read("RefundScan.smt2").replace("@refund", refundGuard);
strictEqual(mapProof(scan), expected + "sat\nunsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(store totals key impl_credit)", "(store totals key value)"],
	["(ite settledCash totals", "(ite false totals"],
	["(or foundRefund ", "(or false "],
	[refundGuard, "(<= amount 0)"],
	["(minimum low (select posted target))", "low"],
	["(store totals key impl_credit)", "(store totals target impl_credit)"],
] as const)
	strictEqual(
		mapProof(scan.replace(from, to)).slice(expected.length).split("\n")[1],
		"sat",
		from,
	);
console.log(
	"Final asset signs determine refund rejection across posting and scan prefixes",
);
strictEqual(
	mapProof(dictionary),
	`${expected}sat\nunsat\nsat\nsat\nsat\nsat\nsat\nunsat\nunsat`,
);
for (const [from, to] of [
	["(store prices target cost)", "(store prices probe cost)"],
	["(store receipts target incomingReceipt)", "receipts"],
	["(store old target true)", "old"],
	["(and queued replaceWallet)", "queued"],
	["(and queued (not finished))", "queued"],
	["(>= laterCash cash)", "true"],
] as const)
	strictEqual(
		mapProof(dictionary.replace(from, to))
			.slice(expected.length)
			.split("\n")[1],
		"sat",
		from,
	);
console.log(
	"Funding frontier preserves arbitrary competing receipts and funded-prefix pruning",
);
const stop = purchase
	.split("\n")
	.find((line) => line.startsWith("(define-fun stop "));
ok(stop);
ok(excluded === "funded" || excluded === "initial");
const workModel = read("FundingWork.smt2")
	.replaceAll("@excluded", excluded === "funded" ? "zeroKey" : "initialKey")
	.replace("; stop", stop)
	.replace(
		"@finished",
		finished === "state === funded" ? "finished" : "(not finished)",
	)
	.replace("@deleted", deleted === "key" ? "original" : "targetId");
for (const [from, to] of [
	["(store extended zeroKey false)", "(store extended other false)"],
	["(store frontier original true)", "frontier"],
	["(ite (= original zeroKey) 0 1)", "1"],
	["(- initialSize (ite fundedPresent 1 0))", "initialSize"],
	["(ite (select extended zeroKey) 1 0)", "0"],
] as const)
	strictEqual(
		mapProof(workModel.replace(from, to)).slice(expected.length).split("\n")[0],
		"sat",
		from,
	);
strictEqual(
	mapProof(workModel),
	`${expected}unsat\nsat\nsat\nsat\nsat\nunsat\nsat\nunsat\nsat\nsat\nsat\nunsat\nsat\nsat`,
);
strictEqual(
	mapProof(workModel.replace("(ite inserted 1 0)", "(ite inserted 2 0)"))
		.slice(expected.length)
		.split("\n")[11],
	"sat",
);
for (const [from, to] of [
	["(store activeKeys original false)", "(store activeKeys targetId false)"],
	["(ite finished (store", "(ite (not finished) (store"],
	["(+ kept (ite finished 0 1))", "kept"],
	["(- remainder pending rewards)", "(- remainder pending)"],
	["(< remainingWork 0)", "(<= remainingWork 0)"],
] as const)
	strictEqual(
		mapProof(workModel.replace(from, to)).slice(expected.length).split("\n")[7],
		"sat",
		from,
	);
console.log(
	"Compiled pending deletion, residual multiplicity and wallet work induction passed",
);
const maximum = lines.find((term) => term.startsWith("(define-fun maximum "));
ok(maximum);
const settlement = `${maximum + invoiceKernel}\n${read("SettlementMap.smt2")
	.replace("@credit", invoiceTerm("credit"))
	.replace("@balance", invoiceTerm("balance"))
	.replace("@deficit", invoiceTerm("deficit"))}`;
strictEqual(verifyFold(settlement), "sat\nunsat\nsat\nsat\nsat");
for (const [original, faulty] of [
	["(store balances key", "(store balances probe"],
	["(before key) line", "(before key) 0.0"],
	["(post outstanding reserve)", "outstanding"],
	["(wallet credit)", "(wallet 0.0)"],
	["(appendCash booked line)", "booked"],
] as const)
	strictEqual(
		verifyFold(settlement.replace(original, faulty)).split("\n")[1],
		"sat",
		original,
	);
const inBand = kernelTerms.get("inBand");
ok(inBand);
const bandProof = read("BandFold.smt2")
	.replace("@operators", lines.slice(1, 4).join("\n"))
	.replace("@inBand", inBand)
	.replace(/@(\w+)/g, (_, name) => invoiceTerm(name));
strictEqual(verifyFold(bandProof), "sat\nunsat\nsat\nsat\nsat");
for (const [before, after] of [
	[inBand, "(and (>= low 0) (<= high 0))"],
	["(ite bounded (minimum quantity to) quantity)", "quantity"],
	["(= covered 0)", "false"],
	["(line after)", "(line before)"],
	[invoiceTerm("accumulate"), "(+ result next previous)"],
	[invoiceTerm("after"), "before"],
] as const)
	strictEqual(
		verifyFold(bandProof.replace(before, after)).split("\n")[1],
		"sat",
		before,
	);
console.log(
	"Emitted band selection, cumulative usage and signed rate differences proved",
);
const amountBounds = read("../data-models/calculator.cue").match(
	/^#Amount:\s+string & =~".*\{0,(\d+)\}.*\{1,(\d+)\}/m,
);
ok(amountBounds);
const fraction = Number(amountBounds[2]);
const digits = 1 + Number(amountBounds[1]) + fraction;
const bound = 10n ** BigInt(digits);
const steps = bound.toString(2).length;
function precisionProof(radix: string, step: string, limit: string) {
	return verifyFold(
		read("RatePrecision.smt2")
			.replaceAll("@fraction", String(fraction))
			.replaceAll("@limit", limit)
			.replaceAll("@bound", bound.toString())
			.replaceAll("@capacity", (2n ** BigInt(steps)).toString())
			.replaceAll("@steps", String(steps))
			.replaceAll("@base", radix)
			.replaceAll("@step", step),
	);
}
strictEqual(
	precisionProof(base, extend, precision),
	`sat${"\nunsat".repeat(6)}`,
);
for (const [radix, step, limit] of [
	["9", extend, precision],
	[base, "9", precision],
	[base, extend, String(steps + fraction - 1)],
] as const)
	strictEqual(precisionProof(radix, step, limit).split("\n")[1], "sat");
console.log(
	"Rate division checks every terminating quotient within",
	steps,
	"extensions",
);
const estimateRow = parse(read("../dist/compare.js")).statements.find(
	(n): n is ts.FunctionDeclaration =>
		ts.isFunctionDeclaration(n) && n.name?.getText() === "estimate",
);
ok(estimateRow?.body);
function commonFields(node: ts.Node) {
	if (ts.isIdentifier(node) && node.text === "request") {
		const parent = node.parent;
		ok(ts.isPropertyAccessExpression(parent) && parent.expression === node);
		ok(["usage", "at", "budget"].includes(parent.name.text));
	}
	ts.forEachChild(node, commonFields);
}
commonFields(estimateRow.body);
const offerFailure = read("OfferFailure.smt2");
const checkOffer = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:15"], {
		input,
		encoding: "utf8",
	}).trim();
strictEqual(checkOffer(offerFailure), "sat\nunsat\nsat\nsat");
for (const [from, to] of [
	["(errorAt n) code)", "(errorAt n) (errorAt n))"],
	["(+ n 1) n) first", "(+ n 1) n) n"],
	[
		"(estimate (row n) usage clock budget)",
		"(estimate (row 0) usage clock budget)",
	],
	["(ite (= (errorAt n) 0)", "(ite true"],
] as const)
	strictEqual(
		checkOffer(offerFailure.replace(from, to)).split("\n")[1],
		"sat",
		from,
	);
const extension = read("FundingExtension.smt2")
	.replace("@credit", invoiceTerm("credit"))
	.replace("@balance", invoiceTerm("balance"))
	.replace("@deficit", invoiceTerm("deficit"));
strictEqual(mapProof(extension), `${expected}sat\nunsat\nsat\nsat\nsat`);
for (const [from, to] of [
	["(creditTo wallet reward)", "wallet"],
	["(<= 0 prior rivalPaid)", "(>= prior 0)"],
	["(= impl_deficit (maximum 0.0 (- n rivalAssets)))", "true"],
	["(- n reserve)", "n"],
	["(>= laterFee 0)", "true"],
	["(>= laterReward 0)", "true"],
	["(>= reward 0)", "true"],
] as const)
	strictEqual(
		mapProof(extension.replace(from, to)).slice(expected.length).split("\n")[1],
		"sat",
		from,
	);
console.log(
	"Equal deficits extend to the same next wallet key at no higher cost for every asset",
);
const premise = dictionary.match(/\(=> sameExtension (.*)\)\n/);
ok(premise?.[1]);
const transfer = [
	extension.slice(0, extension.indexOf("(check-sat)")),
	dictionary
		.slice(0, dictionary.indexOf("(check-sat)"))
		.replace(premise[0], ""),
	read("FundingTransfer.smt2").replace("@premise", premise[1]),
].join("\n");
strictEqual(mapProof(transfer), `${expected}sat\nunsat\nsat\nsat\nsat`);
for (const [from, to] of [
	["(distinct target probe)", "false"],
	["(= competingPrice nextRivalPrice)", "true"],
	["(<= (priceAt fundedKey) cost)", "true"],
	["(store prices target cost)", "prices"],
	["(and queued replaceWallet)", "false"],
	["(creditTo wallet reward)", "wallet"],
	["(<= 0 prior rivalPaid)", "(>= prior 0)"],
] as const)
	strictEqual(
		mapProof(transfer.replace(from, to)).slice(expected.length).split("\n")[1],
		"sat",
		from,
	);
console.log(
	"The compiled map update covers each competing extension including prior funded prefixes",
);
const ordering = provider.match(
	/\(define-fun order \(\) Real\s+([\s\S]+?)\)\n\(declare-const unusedRatio/,
);
ok(ordering?.[1]);
const providerOrder =
	provider.slice(0, provider.indexOf("(declare-const unusedRatio")) +
	read("ProviderOrder.smt2")
		.replace("@sort", invoiceTerm("sort"))
		.replace("@budget", invoiceTerm("budget"))
		.replace("@order", ordering[1]);
strictEqual(run(providerOrder), `${expected}sat\nunsat\nsat\nsat\nsat`);
for (const [from, to] of [
	["(compare leftId rightId)", "(compare rightId leftId)"],
	["(ite leftEstimated (- 1.0)", "(ite leftEstimated 1.0"],
	["(total amount)", "(total 0.0)"],
	["(and estimated ", "(and true "],
	["(<= earlier 0)", "true"],
	["(<= order 0)", "true"],
	["(distinct leftId rightId)", "true"],
] as const)
	strictEqual(
		run(providerOrder.replaceAll(from, to))
			.slice(expected.length)
			.split("\n")[1],
		"sat",
		from,
	);
console.log(
	"Sorted estimates precede unresolved offers and affordable rows form a prefix with deterministic ties",
);
function tariffRow(mode: "volume" | "graduated", end?: string) {
	return invoiceBand(mode, "q", "from", end, "flat", "price", "per");
}
const bandContext = bandProof.split("(check-sat)")[0];
ok(bandContext);
const smaller = arithmetic.match(/^\(define-fun smaller .*$/m)?.[0];
ok(smaller);
const tariffProof = read("TariffReplay.smt2")
	.replace(
		"@band",
		bandContext.replace("(set-logic QF_NRA)", "(set-logic QF_NRA)\n" + smaller),
	)
	.replace("@volumeBound", tariffRow("volume", "to"))
	.replace("@volumeOpen", tariffRow("volume"))
	.replace("@stepBound", tariffRow("graduated", "to"))
	.replace("@stepOpen", tariffRow("graduated"))
	.replace("@arithmetic", arithmetic)
	.replace("@package", packageInvoice("q", "price", "size"));
strictEqual(verifyFold(tariffProof), "unsat\nsat\nsat\nunsat\nsat\nsat\nsat");

const termsModule = parse(read("terms.mts"));
const tariffSource = termsModule.statements.find(
	(n) => ts.isFunctionDeclaration(n) && n.name?.text === "tariff",
);
const tariffPattern =
	parse(`export function tariff(rate:MeterRate,quantity:string,baseline=decimal(rate.baseline),){
const size=decimal(rate.per);
function invoice(q:string){
if(rate.mode==="package")return packageInvoice(q,decimal(rate.bands[0].price),size);
const mode=rate.mode;
return sum(rate.bands.map((band,index)=>{
const start=decimal(band.from);
const next=rate.bands[index+1];
const end=next?decimal(next.from):undefined;
return invoiceBand(mode,q,start,end,decimal(band.flat),decimal(band.price),size,);
}),);
}
return \`(- \${invoice(sum([quantity, baseline]))} \${invoice(baseline)})\`;
}`).statements[0];
ok(tariffSource && tariffPattern);
bind(tariffPattern, tariffSource, new Map());
for (const [from, to, index] of [
	["(< q to)", "(<= q to)", 0],
	["(smaller q to)", "q", 0],
	["(/ price per)", "price", 0],
	["(= price (* per unit))", "true", 0],
	["(certificate after)", "(certificate before)", 0],
	["(ceil (/ q size))", "(floor (/ q size))", 3],
	["(* price (ceil (/ q size)))", "price", 3],
] as const)
	strictEqual(
		verifyFold(tariffProof.replaceAll(from, to)).split("\n")[index],
		"sat",
		from,
	);
console.log(
	"Certificate tariff rows agree with the compiled band fold and exact package ceiling",
);
const folded = read("InvoiceFold.smt2").split("(assert")[0];
ok(folded);
const generate = (high?: string) =>
	adjustedInvoice("reference", "applies", "factor", "deduction", "low", high);
const invoiceReplay =
	arithmetic +
	invoiceKernel +
	folded +
	read("InvoiceReplay.smt2")
		.replace("@capped", generate("high"))
		.replace("@free", generate())
		.replace("@cash", sum(["priorCash", "delta"]))
		.replace("@total", sum(["row", "funding"]))
		.replace("@evidence", all("prior", "matched"));
strictEqual(verifyFold(invoiceReplay), "unsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(smaller high", "(larger high"],
	["(larger low", "(smaller low"],
	["(ite applies", "(ite true"],
	["(ite open", "(ite true"],
	["(and true prior matched)", "matched"],
	["(+ 0.0 row funding)", "row"],
	["(+ 0.0 priorCash delta)", "delta"],
] as const)
	strictEqual(
		verifyFold(invoiceReplay.replace(from, to)).split("\n")[0],
		"sat",
		from,
	);
const comparisonCode = parse(
	ts.transpileModule(read("verify-comparison.mts"), {
		compilerOptions: {
			target: ts.ScriptTarget.ESNext,
			module: ts.ModuleKind.ESNext,
		},
	}).outputText,
);
const verifier = comparisonCode.statements.find(
	(n) => ts.isFunctionDeclaration(n) && n.name?.text === "verifyOffer",
);
ok(verifier && ts.isFunctionDeclaration(verifier) && verifier.body);
const linePattern = parse(`
strictEqual(result.currency,o.currency);
const p=problem();
const active=(w)=>windowAt(w,r.at);
function adjust(start,steps=[]){
for(const step of steps){
p.check("nonempty adjustment window",\`(< \${step.starts ?? 0} \${step.expires ?? 4294967296})\`,"sat");
}
return steps.filter(active).reduce((value,s)=>{
const usage=r.usage.find((u)=>u.dimension===s.dimension);
strictEqual(s.threshold===undefined,s.dimension===undefined);
const applies=s.dimension===undefined?"true":\`(>= \${decimal(usage?.quantity ?? "")} \${decimal(s.threshold ?? "")})\`;
if(s.maximum!==undefined)p.check("active adjustment interval",implies(applies,\`(<= \${decimal(s.minimum)} \${decimal(s.maximum)})\`),"sat");
return p.term(adjustedInvoice(value,applies,decimal(s.factor),decimal(s.deduction),decimal(s.minimum),s.maximum===undefined?undefined:decimal(s.maximum)));
},start);
}
let evidence="true";
function requireLine(condition){evidence=p.term(all(evidence,condition),"Bool");}
let priced="true";
strictEqual(new Set(o.rates.map((rate)=>rate.dimension)).size,o.rates.length);
let cash=decimal(o.fixed);
const usage=new Map();
for(const [i,item] of r.usage.entries()){
const rate=o.rates.find((x)=>x.dimension===item.dimension);
const quantity=rate&&convert(item,rate.unit);
const converted=rate&&convertUnits(item.quantity,item.unit,rate.unit);
if(!rate||!quantity){
strictEqual(result.status,"unpriced");
strictEqual(result.dimension,item.dimension);
p.check("first unpriced dimension",all(priced,String(converted===undefined)),"sat");
return p.prove();
}
ok(converted!==undefined);
priced=p.term(all(priced,tariffDomain(rate),equal(quantity,decimal(converted)),\`(>= \${quantity} 0)\`),"Bool");
const charge=adjust(p.term(tariff(rate,quantity)),rate.adjustments);
if(rate.settlement==="cash")cash=p.term(sum([cash,charge]));
else plus(usage,rate.settlement,charge);
if(result.status==="estimated"){
const line=result.lines[i];
strictEqual(line?.dimension,item.dimension);
strictEqual(line?.settlement,rate.settlement);
requireLine(equal(charge,decimal(line?.amount??"")));
}
}
p.check("exact price for every used tariff",priced,"sat");
`);
for (const [i, stmt] of linePattern.statements.entries()) {
	const actual = verifier.body.statements[i];
	ok(actual);
	bind(stmt, actual, new Map());
}
const finalInvoice = verifier.body.statements.find(
	(n) =>
		ts.isVariableStatement(n) &&
		n.declarationList.declarations[0]?.name.getText() === "total",
);
const totalPattern = parse(
	"const total=adjust(sum([cash,sum(invoices)]),o.adjustments);",
).statements[0];
ok(finalInvoice && totalPattern);
bind(totalPattern, finalInvoice, new Map());
console.log(
	"Comparison certificate preserves every active adjustment, cash line and funding subtotal",
);
const offsetTerm = kernelTerms.get("roundingOffset");
ok(offsetTerm);
const digitsForDivision = read("../dist/decimal.js").match(
	/const DIVISION_SCALE = (\d+);/,
)?.[1];
strictEqual(digitsForDivision, "18");
const packages = read("PackageRoundTrip.smt2")
	.replace("@offset", offsetTerm.replaceAll(/(\d+)\.0\b/g, "$1"))
	.replace("@factor", String(10n ** BigInt(digitsForDivision)));
strictEqual(verifyFold(packages), "unsat\nunsat\nsat\nsat\nsat\nunsat");
for (const [from, to, idx] of [
	["(* 10 stripped)", "(* 9 stripped)", 0],
	["(offset remainder size 0)", "(offset remainder size 1)", 1],
	["(* coefficient packages)", "coefficient", 1],
	["(* normalized scale factor)", "(* normalized scale)", 1],
	["(+ target (offset 0 exact 2))", "(+ target 1)", 1],
	["(< residue d)", "(<= residue d)", 5],
] as const)
	strictEqual(
		verifyFold(packages.replace(from, to)).split("\n")[idx],
		"sat",
		from,
	);
console.log(
	"Package counts survive normalization and half-up decimal division exactly",
);
const installmentLine = purchase.match(/^\(define-fun installment .*$/m)?.[0];
ok(installmentLine);
for (const end of ["hi", undefined]) {
	const fundingProof: string =
		arithmetic +
		read("StageFunding.smt2")
			.replace("@discount", invoiceTerm("discount"))
			.replace("@history", invoiceTerm("history"))
			.replace("@end", end ? "(< position hi)" : "true")
			.replace("@active", invoiceTerm("window"))
			.replace("@prior", stageCount("bought", "(- count 1)", "lo", end))
			.replace("@units", stageCount("bought", "count", "lo", end))
			.replace("@fee", stageFee("u", "price", "bps"))
			.replace("@reward", stageReward("u", "grant"))
			.replace("@credit", invoiceTerm("credit"))
			.replace("@installment", installmentLine);
	strictEqual(verifyFold(fundingProof), "unsat\nsat\nsat\nsat\nsat");
	for (const [from, to] of [
		["(- count 1)", "count"],
		["(<= lo position)", "(< lo position)"],
		["(* u grant)", "grant"],
		["(* u price", "(* 1.0 price"],
		["(> u 0)", "(>= u 0)"],
		["(and activeGrant inStage)", "inStage"],
	] as const)
		strictEqual(
			verifyFold(fundingProof.replace(from, to)).split("\n")[0],
			"sat",
			from,
		);
}
const bundles = verifier.body.statements.find(
	(n) => ts.isForOfStatement(n) && n.initializer.getText() === "const b",
);
const bundlePattern = parse(`for(const b of (o.bundles??[]).filter(active)){
const chosen=purchases.find((x)=>x.id===b.id);
if(chosen){seen.push(chosen.id);ok(Number.isSafeInteger(chosen.count)&&chosen.count>0);}
const count=p.choice(b.id,0,b.limit-b.purchased);
requireLine(equal(count,decimal(chosen?.count??0)));
const rewards=new Map(),earned=new Map();
const pieces=b.stages.map((stage,j)=>{
const next=b.stages[j+1];
const units=p.term(stageCount(decimal(b.purchased),count,decimal(stage.after),next?decimal(next.after):undefined));
for(const g of stage.rewards.filter(active)){
const value=stageReward(units,decimal(g.amount));
plus(rewards,g.asset,value);
plus(assets,g.asset,value);
for(const table of [issued,earned])table.set(g.asset,any([table.get(g.asset)??"false",\`(> \${units} 0)\`]));
}
return stageFee(units,decimal(b.price),decimal(stage.discountBps));
});
const price=p.term(sum(pieces));invoices.push(price);
if(chosen)requireLine(all(equal(price,decimal(chosen.cash)),recordMatches(rewards,chosen.rewards,earned)));
}`).statements[0];
ok(bundles && bundlePattern);
bind(bundlePattern, bundles, new Map());
console.log(
	"Progressive purchase receipts preserve discounted cash, active reward balances and reward presence",
);
bind(
	parse(`let left=100000;
const ids = new Set();
for(const b of o.bundles ?? []){
 guard?.("duplicate bundle",ids.has(b.id),String(ids.has(b.id)));
 ids.add(b.id);
 guard?.("invalid bundle schedule",b.purchased>b.limit||b.stages[0].after!==0,\`(or (> \${b.purchased} \${b.limit}) (distinct \${b.stages[0].after} 0))\`);
 guard?.("purchase thresholds must increase", b.stages.some((stage,i)=>stage.after<=(b.stages[i-1]?.after??-1)),any(b.stages.slice(1).map((s,i)=>\`(<= \${s.after} \${b.stages[i]?.after??0})\`)));
 if(!window(b))continue;
 let pending=[...frontier.values()].filter(unpaid);
 let index=0;
 for(let prior=b.purchased;pending.length&&prior<b.limit;prior++){
 left-=pending.length;
 if(left<0)return "incomplete";
 while((b.stages[index+1]?.after??Infinity)<=prior)index++;
 const stage=b.stages[index];ok(stage);
 left-=stage.rewards.length;
 if(left<0)return "incomplete";
 const credits=grants(stage.rewards);
 pending=pending.map((row)=>{
 const target=reduce(row,credits);
 frontier.set(identity(target),target);
 return target;
 }).filter(unpaid);
 }
}
return [...frontier.values()].some((row)=>!unpaid(row))?"funded":"short";`),
	parse(
		fragment
			.slice(begin + 6)
			.map((n) => n.getText())
			.join("\n"),
	),
	new Map(),
);
const advance = purchase
	.split("\n")
	.find((line) => line.startsWith("(define-fun advanceStage "));
ok(advance);
const workReplay = read("WorkReplay.smt2")
	.replace("@limit", invoiceTerm("limit"))
	.replace("@history", invoiceTerm("history"))
	.replace(
		"@guards",
		[
			advance,
			stop,
			`(define-fun rowLimit () Bool ${rowLimit})`,
			`(define-fun rewardLimit () Bool ${rewardLimit})`,
		].join("\n"),
	);

strictEqual(verifyFold(workReplay), "sat\nunsat\nsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(< historyCount cap)", "(<= historyCount cap)"],
	["(<= thresholdNext historyCount)", "(< thresholdNext historyCount)"],
	["(- left pending)", "left"],
	["(- afterRows rewards)", "afterRows"],
	["(< afterRows 0)", "(<= afterRows 0)"],
	["(< afterGrants 0)", "(<= afterGrants 0)"],
	["(ite rowLimit 1", "(ite rowLimit 2"],
	["(ite rewardLimit 2", "(ite rewardLimit 3"],
	["(+ bought (- count 1))", "(+ bought count)"],
] as const)
	strictEqual(
		verifyFold(workReplay.replace(from, to)).split("\n")[1],
		"sat",
		from,
	);
console.log(
	"Compiled funding and replay agree on the first work cutoff before stage selection or credit issuance",
);
bind(
	parse(`function window(w){
guard?.("empty pricing window",(w.starts??0)>=(w.expires??4294967296),\`(<= \${w.expires??4294967296} \${w.starts??0})\`);
return windowAt(w,r.at);
}
function grants(list=[],out=new Map()){
for(const g of list){
guard?.("cash cannot be issued as a grant",g.asset==="cash",String(g.asset==="cash"));
if(window(g))out.set(g.asset,add(out.get(g.asset)??zero,amount(g.amount)));
}
return out;
}
const balances=grants(o.balances);
grants(o.reserves,needs);`),
	parse(
		fragment
			.slice(0, begin)
			.map((n) => n.getText())
			.join("\n"),
	),
	new Map(),
);
const helpers = parse(
	ts.transpileModule(read("terms.mts"), {
		compilerOptions: {
			target: ts.ScriptTarget.ESNext,
			module: ts.ModuleKind.ESNext,
		},
	}).outputText,
);
for (const [name, pattern] of [
	[
		"windowAt",
		"export function windowAt(w,time){return time >= (w.starts ?? 0) && time < (w.expires ?? Infinity);}",
	],
	[
		"any",
		`export function any(conditions){return \`(or false \${conditions.join(" ")})\`;}`,
	],
] as const) {
	const source = helpers.statements.find(
		(n) => ts.isFunctionDeclaration(n) && n.name?.text === name,
	);
	ok(source);
	bind(parse(pattern), parse(source.getText()), new Map());
}
const grantReplay = read("GrantReplay.smt2").replace(
	/@(\w+)/g,
	(_, name: string) => {
		const term = grantTerms.get(name);
		ok(term, name);
		return term;
	},
);
strictEqual(verifyFold(grantReplay), `sat\nunsat${"\nsat".repeat(6)}`);
for (const [from, to] of [
	["(>= start end)", "(> start end)"],
	["(< at end)", "(<= at end)"],
	["(or badPrefix (and", "(or false (and"],
	["(<= current previous)", "(< current previous)"],
	["(ite seen 1", "(ite seen 2"],
	["(ite cashAsset 1", "(ite cashAsset 2"],
	["(or present (= grant 3))", "(or present (> value 0))"],
	["(+ wallet value)", "wallet"],
] as const)
	strictEqual(
		verifyFold(grantReplay.replace(from, to)).split("\n")[1],
		"sat",
		from,
	);
console.log(
	"Compiled wallet and replay agree on bundle errors, grant windows and zero-value presence",
);
const exhausted = replay.statements.find(
	(n) => ts.isFunctionDeclaration(n) && n.name?.text === "exhausted",
);
ok(exhausted);
bind(
	parse(`export function exhausted(r,o,usage,p){
const needs=new Map();
for(const item of r.usage){
const rate=o.rates.find((x)=>x.dimension===item.dimension);
ok(rate);
if(rate.settlement==="cash")continue;
const q=convertUnits(item.quantity,item.unit,rate.unit);
ok(q);
let v=incrementalRate(rate,amount(q));
for(const a of rate.adjustments??[]){
if(!windowAt(a,r.at))continue;
if(a.dimension!==undefined){
const measured=r.usage.find((u)=>u.dimension===a.dimension);
ok(measured&&a.threshold!==undefined);
if(cmp(amount(measured.quantity),amount(a.threshold))<0)continue;
}
v=max(amount(a.minimum),sub(mul(v,amount(a.factor)),amount(a.deduction)));
if(a.maximum!==undefined)v=min(v,amount(a.maximum));
}
needs.set(rate.settlement,add(needs.get(rate.settlement)??zero,v));
}
for(const [asset,value] of usage){
const n=needs.get(asset);ok(n);
p.check("funding replay demand",\`(not \${equal(value,decimal(fmt(n)))})\`,"unsat");
}
return replayWallet(r,o,needs)==="incomplete";
}`),
	parse(exhausted.getText()),
	new Map(),
);
const fundingGate = parse(`
const negative=any(Array.from(usage.values(),(x)=>\`(< \${x} 0)\`));
if(result.status==="credit-refund-unsupported"){
p.check("credit refund",negative,"sat");
return p.prove();
}
ok(result.status==="estimated"||result.status==="insufficient-credits"||result.status==="incomplete");
p.check("unexpected credit refund",negative,"unsat");
strictEqual(exhausted(r,o,usage,p),result.status==="incomplete");`);
for (const [i, stmt] of fundingGate.statements.entries()) {
	const actual = verifier.body.statements[linePattern.statements.length + i];
	ok(actual);
	bind(stmt, actual, new Map());
}
const invoicePlus = helpers.statements.find(
	(n) => ts.isFunctionDeclaration(n) && n.name?.text === "plus",
);
ok(invoicePlus);
bind(
	parse(
		'export function plus(table,key,delta){table.set(key,sum([table.get(key)??"0.0",delta]));}',
	),
	parse(invoicePlus.getText()),
	new Map(),
);
const refund = grantTerms.get("refund");
ok(refund);
const demand =
	invoiceReplay.slice(0, invoiceReplay.indexOf("(push)")) +
	read("DemandReplay.smt2")
		.replace("@credit", invoiceTerm("credit"))
		.replace("@refund", refund)
		.replace("@invoice", sum(["oldInvoice", "replay"]));
strictEqual(verifyFold(demand), `unsat${"\nsat".repeat(5)}`);
for (const [from, to] of [
	["(< measured threshold)", "(<= measured threshold)"],
	["(smaller lowered high)", "lowered"],
	[
		"(larger low (- (* concrete factor) deduction))",
		"(- (* concrete factor) deduction)",
	],
	["(+ oldReplay recomputed)", "recomputed"],
	["(+ 0.0 oldInvoice replay)", "oldInvoice"],
	["(or replayHas touched)", "replayHas"],
	["(< afterInvoice 0)", "(<= afterInvoice 0)"],
	["(or negative (and", "(or false (and"],
	["(ite touched (+ oldReplay", "(ite true (+ oldReplay"],
] as const)
	strictEqual(verifyFold(demand.replace(from, to)).split("\n")[0], "sat", from);
console.log(
	"Funding replay preserves signed settlement balances, presence and final refund decisions",
);
const reportVerifier = comparisonCode.statements.find(
	(n) => ts.isFunctionDeclaration(n) && n.name?.text === "verifyReport",
);
ok(reportVerifier);
bind(
	parse(`function verifyReport(r,report){
deepStrictEqual(report.map((x)=>x.id).sort(),r.offers.map((x)=>x.id).sort());
let checks=0;
const p=problem();
for(const [i,result] of report.entries()){
 const o=r.offers.find((x)=>x.id===result.id);
 ok(o);
 checks+=verifyOffer(r,o,result);
 const prev=report[i-1];
 if(!prev)continue;
 if(prev.status==="estimated"&&result.status==="estimated"){
 p.check("offer ordering",\`(\${prev.id<result.id?"<=":"<"} \${decimal(prev.cash)} \${decimal(result.cash)})\`,"sat");
 }else if(prev.status!=="estimated")ok(result.status!=="estimated"&&prev.id<result.id);
}
return checks+p.prove();
}`),
	parse(reportVerifier.getText()),
	new Map(),
);
const orderReplay =
	providerOrder.slice(0, providerOrder.indexOf("(check-sat)")) +
	read("OrderReplay.smt2");
const pairs = (input: string) => run(input).slice(expected.length);
strictEqual(pairs(orderReplay), `sat\nunsat${"\nsat".repeat(5)}`);
for (const [from, to] of [
	["(ite (< i j) (<= x y) (< x y))", "(<= x y)"],
	["(<= x y) (< x y)", "(< x y) (< x y)"],
	["(and (not b) (< i j))", "(not b)"],
	["(ite (not a) (and", "(ite a (and"],
	["(and checked adjacent)", "adjacent"],
	["(and checked adjacent)", "checked"],
	["(ite (= probeId rightId) 1 0)", "0"],
	["(distinct leftId rightId thirdId)", "true"],
] as const)
	strictEqual(pairs(orderReplay.replace(from, to)).split("\n")[1], "sat", from);
console.log(
	"Every adjacent certificate check agrees with compiled provider ordering across all report prefixes",
);
const bundleIndex = verifier.body.statements.indexOf(bundles);
const setupIndex =
	linePattern.statements.length + fundingGate.statements.length;
bind(
	parse(`
if(result.status==="incomplete"){
deepStrictEqual(result,{id:o.id,currency:o.currency,status:"incomplete",});
return p.prove();
}
const required=new Map(usage),assets=new Map(),issued=new Map();
for(const g of(o.reserves??[]).filter(active))plus(required,g.asset,decimal(g.amount));
for(const g of(o.balances??[]).filter(active)){
plus(assets,g.asset,decimal(g.amount));
issued.set(g.asset,"true");
}
const purchases=result.status==="estimated"?result.purchases:[];
const invoices=[];
const seen=[];
`),
	parse(
		verifier.body.statements
			.slice(setupIndex, bundleIndex)
			.map((n) => n.getText())
			.join("\n"),
	),
	new Map(),
);
bind(
	parse(`
deepStrictEqual(seen,purchases.map((x)=>x.id));
for(const [asset,minimum] of required)p.requireTerm(\`(>= \${assets.get(asset)??"0"} \${minimum})\`);
if(result.status!=="estimated"){
p.check("fundable wallet","true","unsat");
return p.prove();
}
strictEqual(result.lines.length,r.usage.length);
strictEqual(result.fixed,o.fixed);
const total=adjust(sum([cash,sum(invoices)]),o.adjustments);
for(const [asset,value] of usage){
 plus(assets,asset,\`(- \${value})\`);
 issued.set(asset,"true");
}
p.check("invoice and wallet witness",all(evidence,recordMatches(usage,result.usage),recordMatches(assets,result.remaining,issued),equal(total,decimal(result.cash)),equal(String(result.withinBudget),r.budget===undefined?"true":\`(<= \${total} \${decimal(r.budget)})\`)),"sat");
p.check("cheaper funding",\`(< \${sum(invoices)} \${sum(purchases.map((x)=>decimal(x.cash)))})\`,"unsat");
p.check("lower final invoice",\`(< \${total} \${decimal(result.cash)})\`,"unsat");
return p.prove();
`),
	parse(
		verifier.body.statements
			.slice(bundleIndex + 1)
			.map((n) => n.getText())
			.join("\n"),
	),
	new Map(),
);
const remainingField = recordMatches(
	new Map([["asset", "remainder"]]),
	{ asset: "17" },
	new Map([["asset", "visible"]]),
).replace("17.0", "reported");
const remainingReplay = read("RemainingReplay.smt2")
	.replace("@credit", invoiceTerm("credit"))
	.replace("@deficit", invoiceTerm("deficit"))
	.replace("@balance", invoiceTerm("balance"))
	.replace("@minimum", sum(["usage", "reserve"]))
	.replace("@subtract", sum(["booked", "(- usage)"]))
	.replace("@match", remainingField);
strictEqual(verifyFold(remainingReplay), `sat\nunsat${"\nsat".repeat(5)}`);
for (const [from, to] of [
	["(>= booked due)", "(> booked due)"],
	["(+ 0.0 usage reserve)", "usage"],
	["(+ 0.0 booked (- usage))", "booked"],
	["(ite used true issued)", "issued"],
	["(ite used true issued)", "(or used counted)"],
	["(or counted used)", "counted"],
	["(= remainder reported)", "true"],
	["(and okPrefix enough)", "enough"],
] as const)
	strictEqual(
		verifyFold(remainingReplay.replace(from, to)).split("\n")[1],
		"sat",
		from,
	);
console.log(
	"Receipt funding, reserve retention and remaining balances agree for arbitrary settlement keys",
);
