import "./journal-blocks.mts";
import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { bind, parse } from "./bind.mts";
import { ledgerKernel } from "./check-interpreter.mts";
import { kernelTerms } from "./check-kernel.mts";
import { unboundedExpiry } from "./scenario.mts";
import { all, any, choose, recordMatches, sum } from "./terms.mts";

const read = (file: string) =>
	readFileSync(new URL(file, import.meta.url), "utf8");
const holes = new Map<string, ts.Node>();
const journalProgram = parse(read("../dist/journal.js"));
bind(
	parse(`import { parseAmount } from "./_generated/cue/data_models/parse.js";
import { compareDecimal as cmp, formatDecimal as fmt, multiplyDecimal as mul, DECIMAL_ZERO as zero, } from "./decimal.js";
import { accrue, active, amounts } from "./funding.js";
import { adjust, initial, interpret, lower, settled } from "./interpreter.js";
import { append, emptyLog, receipt, records } from "./journal-log.js";
import { rebateDue, validAt } from "./kernel.js";
import { bounded, quantize } from "./measurement.js";
import { amount, incrementalRate } from "./rates.js";
function requireValue(values, name) {
    const value = values.get(name);
    if (!value)
        throw new RangeError("unknown value", {cause:name});
    return value;
}
export function journal(plan, currency) {
    const grants = plan.balances ?? [];
    const opening = grants.map((grant, index) => ({
        account: grant.asset,
        starts: grant.starts ?? $defaultStart,
        expires: grant.expires ?? $defaultExpiry,
        key: String(index),
    }));
    if (opening.some((lot) => $emptyGrant))
        throw new RangeError("empty grant window");
    let lots=emptyLog();
 for(const lot of opening)lots=append(lots,lot);
 const tariffs = new Map((plan.tariffs ?? []).map((rate) => [rate.dimension, rate]));
    let state = interpret(initial(), grants.map((grant, index) => ({
        kind: "credit",
        key: String(index),
        amount: amount(grant.amount),
    })));
    function apply(kind, key = "", quantity = zero) {
        state = interpret(state, [{ kind, key, amount: quantity }]);
    }
    let entries=emptyLog();
    let at = 0;
    let meters = new Map();
    function balances() {
        const assets = new Map();
        for (const lot of records(lots))
            if (validAt(BigInt(at), BigInt(lot.starts), BigInt(lot.expires)))
                accrue(assets, lot.account, requireValue(state.lots, lot.key));
        return assets;
    }
    function read(ref) {
        if (ref === "subtotal")
            return $subtotalValue;
        if (ref === "total")
            return $totalValue;
        if (ref === "at")
            return $clockValue;
        const colon = ref.indexOf(":");
        const key = ref.slice($offset);
        if ($literal)
            return amount(parseAmount(ref));
        if (!key)
            throw new RangeError("empty reference");
        switch (ref.slice(0, colon)) {
            case "meter":
                return $meterValue;
            case "balance":
                return $balanceValue;
            case "count":
                return $countValue;
            case "line":
                return $lineValue;
            case "paid":
                return $paidValue;
            case "var":
                return $varValue;
            default:
                throw new RangeError("unknown reference", {cause:ref});
        }
    }
    function matches(conditions = []) {
        return conditions.every((test) => {
            const order = cmp(read(test.left), read(test.right));
            return {
                lt: $lt,
                le: $le,
                eq: $eq,
                ne: $ne,
                ge: $ge,
                gt: $gt,
            }[test.relation];
        });
    }
    function value(spec) {
        let result = read(spec.quantity);
        let delta = 0n;
        if ($requested) {
            const rate = tariffs.get(spec.tariff);
            if ($unusable)
                throw new RangeError("expected a named base tariff without adjustments");
            if ($negative)
                throw new RangeError("negative metered usage");
            result = incrementalRate({
                ...rate,
                baseline: spec.baseline === undefined
                    ? rate.baseline
                    : fmt(read(spec.baseline)),
            }, result);
            delta = result.coefficient;
        }
        else if ($orphan)
            throw new RangeError("baseline requires a tariff");
        if (spec.price !== undefined)
            result = bounded(mul(result, read(spec.price)));
        const basis = read(spec.per ?? "1");
        if ($nonpositive)
            throw new RangeError("nonpositive denominator");
        const deduction = read(spec.deduct ?? "0");
        const low = read(spec.minimum ?? "0");
        const high = read(spec.maximum ?? "0");
        if ($inverted)
            throw new RangeError("inverted valuation limits");
        result = adjust(result, spec.per !== undefined, basis, deduction, spec.minimum !== undefined, low, spec.maximum !== undefined, high);
        return { amount: quantize(result, spec), delta };
    }
    function post(rule, posting) {
        const { account, exchange, lifetime } = posting;
        const assessed = value(posting.value);
        const source = posting.currency ?? currency;
        const resolved = lower(posting.kind, rebateDue(assessed.delta, assessed.amount.coefficient), assessed.amount, lifetime !== undefined, posting.currency !== undefined, source !== currency, exchange !== undefined, read(exchange ?? "1"));
        if ($invalidPosting)
            throw new RangeError("invalid posting direction, lifetime or currency exchange");
        const { action: kind, magnitude: quantity } = resolved;
        const entry = { at, rule, account, kind, amount: fmt(quantity) };
        if (kind === "set")
            apply(kind, account, quantity);
        else if (kind === "credit") {
            const key = String(lots.length);
            apply(kind, key, quantity);
            lots=append(lots,{
                account,
                starts: at,
                expires: lifetime === undefined ? Number.MAX_SAFE_INTEGER : $expiry,
                key,
            });
        }
        else if (kind === "debit") {
            apply(kind, account, quantity);
            for (const lot of records(lots,(a, b) => $sort)) {
                if (settled(state))
                    break;
                if ($owner &&
                    validAt(BigInt(at), BigInt(lot.starts), BigInt(lot.expires)))
                    apply("consume", lot.key);
            }
            if (!settled(state))
                return false;
        }
        else {
            const cash = bounded(resolved.converted);
            apply(kind, account, resolved.units);
            bounded(state.total);
            bounded(state.subtotal);
            entries=append(entries,{ ...entry, currency: source, converted: fmt(cash), });
            return true;
        }
        entries=append(entries,entry);
        return true;
    }
    function eligible(rule) {
        if (!active(rule, at))
            return false;
        if (rule.cycleSeconds !== undefined &&
            $cycle)
            return false;
        return ((rule.limit === undefined ||
            $under) &&
            matches(rule.conditions));
    }
    return {
        begin(time, measured) {
            at = time;
            meters = measured;
            apply("begin");
        },
        eligible,
        matches,
        execute(rule) {
            const prior = state;
            const savedLots=lots;
            const savedEntries=entries;
            let committed = false;
            try {
                for (const posting of rule.postings ?? [])
                    if (!post(rule.id, posting))
                        return false;
                apply("count", rule.id);
                committed = true;
                return true;
            }
            finally {
                if ($guard) {
                    state = prior;
                    lots=savedLots;
                    entries=savedEntries;
                }
            }
        },
        close() {
            apply("close");
            return matches(plan.requirements);
        },
        finish(outcome) {
            return {
                currency,
                units: outcome === undefined ? "0" : fmt(read(outcome)),
                cash: fmt(state.total),
                exposure: fmt(state.peak),
                remaining: amounts(balances()),
                counts: amounts(state.counts),
                variables: amounts(state.variables),
                entries: receipt(entries),
            };
        },
    };
}
`),
	journalProgram,
	holes,
);
const bindings = new Map(
	Object.entries({
		order: "ord",
		"spec.tariff": "tariff",
		"spec.baseline": "baseline",
		"spec.minimum": "hasLow",
		"spec.maximum": "hasHigh",
		undefined: "false",
		rate: "found",
		"rate.adjustments?.length": "adjusted",
		"result.coefficient": "quantity",
		"basis.coefficient": "divisor",
		"0n": "0",
		"cmp(low, high)": "order",
		"resolved.valid": "accepted",
		"lot.starts": "start",
		"lot.expires": "expiry",
		colon: "colon",
		"1": "1",
		"cmp(state.counts.get(rule.id) ?? zero, amount(String(rule.limit)))": "ord",
		"lot.account": "owner",
		account: "account",
		"a.expires": "a",
		"b.expires": "b",
		at: "stamp",
		lifetime: "lifetime",
		"rule.starts ?? 0": "start",
		"rule.cycleSeconds": "cycle",
		"rule.activeSeconds ?? 0": "duration",
		committed: "committed",
		"0": "0",
	}),
);
const operators = new Map(
	Object.entries({
		"===": "=",
		"||": "or",
		"&&": "and",
		"!==": "distinct",
		"<": "<",
		"<=": "<=",
		">": ">",
		">=": ">=",
		"+": "+",
		"-": "-",
		"%": "mod",
	}),
);
function emit(n: ts.Node): string {
	const v = bindings.get(n.getText());
	if (v) return v;
	if (
		ts.isPrefixUnaryExpression(n) &&
		n.operator === ts.SyntaxKind.ExclamationToken
	)
		return `(not ${emit(n.operand)})`;
	if (ts.isParenthesizedExpression(n)) return emit(n.expression);
	ok(ts.isBinaryExpression(n), n.getText());
	const op = operators.get(n.operatorToken.getText());
	ok(op);
	return `(${op} ${emit(n.left)} ${emit(n.right)})`;
}
const literal = holes.get("$literal"),
	offset = holes.get("$offset");
ok(literal && offset);
holes.delete("$literal");
holes.delete("$offset");
const under = holes.get("$under");
const cycle = holes.get("$cycle");
ok(under && cycle);
holes.delete("$under");
const valuationTemplate = read("ValuationAdmission.smt2");
const admission = new Map<string, string>();
for (const [, name] of valuationTemplate.matchAll(/@(\w+)/g)) {
	ok(name);
	if (admission.has(name)) continue;
	const field = holes.get(`$${name}`);
	ok(field, name);
	if (name === "defaultStart" || name === "defaultExpiry") {
		const term = field.getText();
		ok(term === "Number.MAX_SAFE_INTEGER" || term === "0");
		admission.set(name, term === "0" ? "0" : "cap");
	} else admission.set(name, emit(field));
	holes.delete(`$${name}`);
}
const sources = new Map(
	Object.entries({
		"state.subtotal": "subtotal",
		"state.total": "total",
		"amount(String(at))": "timestamp",
		meters: "1",
		"balances()": "2",
		"state.counts": "3",
		"state.lines": "4",
		"state.paid": "5",
		"state.variables": "6",
	}),
);
function resolve(node: ts.Node) {
	const raw = node.getText();
	const value = sources.get(raw);
	if (value) return value;
	if (ts.isCallExpression(node)) {
		strictEqual(node.expression.getText(), "requireValue");
		strictEqual(node.arguments.length, 2);
		strictEqual(node.arguments[1]?.getText(), "key");
		const index = sources.get(node.arguments[0]?.getText() ?? "");
		ok(index, raw);
		return `(readKey ${index} true)`;
	}
	ok(
		ts.isBinaryExpression(node) &&
			node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken &&
			node.right.getText() === "zero",
		raw,
	);
	const fetch = node.left;
	ok(
		ts.isCallExpression(fetch) &&
			ts.isPropertyAccessExpression(fetch.expression) &&
			fetch.expression.name.text === "get",
		raw,
	);
	strictEqual(fetch.arguments.length, 1);
	strictEqual(fetch.arguments[0]?.getText(), "key");
	const index = sources.get(fetch.expression.expression.getText());
	ok(index, raw);
	return `(readKey ${index} false)`;
}
const operands = new Map<string, string>();
const resolution = read("OperandResolution.smt2").replace(
	/@(\w+)/g,
	(_, key: string) => {
		const id = `$${key}`;
		const node = holes.get(id);
		ok(node, key);
		holes.delete(id);
		const term = resolve(node);
		operands.set(key, term);
		return term;
	},
);
const lines = [...holes].map(([name, node]) => {
	const int = name === "$sort" || name === "$expiry";
	const expr = emit(node);
	const define = (term: string) =>
		`(define-fun impl_${name.slice(1)} () ${int ? "Int" : "Bool"} ${term})`;
	return {
		actual: define(expr),
		mutant: define(int ? `(+ 1 ${expr})` : `(not ${expr})`),
	};
});
const proof = read("Atomic.smt2").replace(
	"; predicates",
	lines.map((l) => l.actual).join("\n"),
);
const check = (text: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
		encoding: "utf8",
		input: text,
	}).trim();
strictEqual(check(proof), "sat\nunsat");
for (const { actual, mutant } of lines)
	strictEqual(check(proof.replace(actual, mutant)), "sat\nsat", actual);
console.log(
	"Compiled journal predicates, debit prefix and transaction rollback proved",
);
const guard = holes.get("$guard");
ok(guard);
const transaction =
	ledgerKernel + read("RuleTransaction.smt2").replace("@guard", emit(guard));
strictEqual(check(transaction), "sat\nunsat\nsat\nunsat\nsat\nsat\nsat");
for (const [before, after, index] of [
	["(store current cursor item)", "(store current probe item)", 1],
	["(= instruction refund)", "(= instruction count)", 1],
	["(step working count rule 0)", "working", 3],
	["(ite rollback prior", "(ite rollback working", 3],
	["(ite rollback checkpoint cursor)", "cursor", 3],
	["(not committed)", "(not allPosted)", 3],
	["(step working count rule 0)", "(step prior count rule 0)", 3],
] as const)
	strictEqual(
		check(transaction.replace(before, after)).split("\n")[index],
		"sat",
		before,
	);
const eligibility =
	ledgerKernel +
	read("RuleEligibility.smt2")
		.replace(
			"@cycle",
			emit(cycle)
				.replace("(mod (- stamp start) cycle)", "phase")
				.replace(/\bstart\b/g, "first"),
		)
		.replace("@under", emit(under));
strictEqual(check(eligibility), "unsat\nsat\nunsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(< ord 0)", "(<= ord 0)"],
	["(>= phase duration)", "(> phase duration)"],
	["(>= stamp end)", "(> stamp end)"],
	["(= previous pass)", "true"],
	["(ite readable (ite holds pass fail) error)", "(ite holds pass fail)"],
	["(step s count id 0)", "(step s count other 0)"],
	["(<= end first)", "(< end first)"],
] as const)
	strictEqual(check(eligibility.replace(from, to)).split("\n")[2], "sat", from);
const reference = read("Reference.smt2")
	.replace("@literal", emit(literal))
	.replace("@offset", emit(offset));
strictEqual(check(reference), "sat\nunsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(< colon 0)", "(<= colon 0)"],
	["(+ colon 1)", "colon"],
	["(and literal separator)", "separator"],
	["(str.++ key token)", "key"],
	["(or (not active) valid)", "valid"],
	["(or (not required) present)", "present"],
	["(> size 0)", "true"],
] as const)
	strictEqual(check(reference.replace(from, to)).split("\n")[1], "sat", from);
function valuationAdmission(fault?: string) {
	return check(
		valuationTemplate.replace(/@(\w+)/g, (_, key: string) => {
			const term = admission.get(key);
			ok(term, key);
			if (key !== fault) return term;
			return key === "defaultStart" || key === "defaultExpiry"
				? `(+ ${term} 1)`
				: `(not ${term})`;
		}),
	);
}
strictEqual(
	valuationAdmission(),
	"sat\nunsat" + "\nsat".repeat(8) + "\nunsat" + "\nsat".repeat(4),
);
for (const key of admission.keys())
	strictEqual(
		valuationAdmission(key).split("\n")[key.startsWith("default") ? 10 : 1],
		"sat",
		key,
	);
console.log(
	"Valuation guard order, posting acceptance and grant windows verified",
);

strictEqual(check(resolution), "sat\nunsat\nsat\nsat");
strictEqual(operands.size, 9);
for (const [key, term] of operands) {
	const actual = term.startsWith("(") ? term : `(ok ${term})`;
	strictEqual(
		check(resolution.replace(actual, "(ok 0.0)")).split("\n")[1],
		"sat",
		key,
	);
}
console.log(
	"Journal scalar reads and all six reference namespaces resolve or reject as specified",
);

const stages = new Map<string, [number, string]>();
function stage(site: string, id: number, term: string) {
	stages.set(site, [id, term]);
}
function valuationGuard(name: string) {
	const term = admission.get(name);
	ok(term, name);
	return term;
}
const requested = valuationGuard("requested");
stage("read(spec.quantity)", 1, "badQuantity");
stage(
	"expected a named base tariff without adjustments",
	2,
	`(and ${requested} ${valuationGuard("unusable")})`,
);
stage(
	"negative metered usage",
	3,
	`(and ${requested} ${valuationGuard("negative")})`,
);
stage("read(spec.baseline)", 4, `(and ${requested} baseline badBaseline)`);
stage("incrementalRate", 5, `(and ${requested} badRate)`);
stage(
	"baseline requires a tariff",
	6,
	`(and (not ${requested}) ${valuationGuard("orphan")})`,
);
stage("read(spec.price)", 7, "(and price badPrice)");
stage(
	"bounded(mul(result, read(spec.price)))",
	8,
	"(and price productOverflow)",
);
stage('read(spec.per ?? "1")', 9, "(and per badBasis)");
stage("nonpositive denominator", 10, valuationGuard("nonpositive"));
stage('read(spec.deduct ?? "0")', 11, "(and deduction badDeduction)");
stage('read(spec.minimum ?? "0")', 12, "(and hasLow badLow)");
stage('read(spec.maximum ?? "0")', 13, "(and hasHigh badHigh)");
stage("inverted valuation limits", 14, valuationGuard("inverted"));
stage("quantize", 15, "badQuantization");
stage('read(exchange ?? "1")', 16, "(and exchange badExchange)");
stage(
	"invalid posting direction, lifetime or currency exchange",
	17,
	valuationGuard("invalidPosting"),
);
stage("return false;", 18, "(and (= action 2) shortfall)");
const cash = "(and (not (= action 0)) (not (= action 1)) (not (= action 2)))";
stage("bounded(resolved.converted)", 19, `(and ${cash} cashOverflow)`);
stage("bounded(state.total)", 20, `(and ${cash} totalOverflow)`);
stage("bounded(state.subtotal)", 21, `(and ${cash} subtotalOverflow)`);

const bodies = new Map<string, ts.Block>();
function locate(node: ts.Node) {
	if (ts.isFunctionDeclaration(node) && node.name && node.body)
		bodies.set(node.name.text, node.body);
	ts.forEachChild(node, locate);
}
locate(journalProgram);
const order: [number, string][] = [];
function collect(node: ts.Node) {
	ts.forEachChild(node, collect);
	if (ts.isCallExpression(node) && node.expression.getText() === "value") {
		const valuation = bodies.get("value");
		ok(valuation);
		collect(valuation);
		return;
	}
	if (
		!(
			ts.isCallExpression(node) ||
			ts.isStringLiteral(node) ||
			ts.isReturnStatement(node)
		)
	)
		return;
	const site = ts.isStringLiteral(node) ? node.text : node.getText();
	const item =
		stages.get(site) ??
		(ts.isCallExpression(node)
			? stages.get(node.expression.getText())
			: undefined);
	if (item) order.push(item);
}
const post = bodies.get("post");
ok(post);
collect(post);
strictEqual(order.length, 21);
strictEqual(new Set(order.map(([id]) => id)).size, 21);
const sequence = read("PostingOrder.smt2");
function orderedResult(program: [number, string][], witnesses: boolean) {
	const term = program.reduceRight(
		(tail, [id, test]) => `(ite ${test} ${id} ${tail})`,
		"0",
	);
	return check(
		sequence
			.replace("@compiled", term)
			.replace(
				"@witnesses",
				witnesses
					? Array.from(
							{ length: 22 },
							(_, i) => `(push)(assert (= outcome ${i}))(check-sat)(pop)`,
						).join("\n")
					: "",
			),
	);
}
strictEqual(orderedResult(order, true), `sat\nunsat${"\nsat".repeat(22)}`);
for (const [id] of order)
	strictEqual(
		orderedResult(
			order.filter(([i]) => i !== id),
			false,
		),
		"sat\nsat",
		String(id),
	);
for (const [x, y] of [
	[1, 2],
	[4, 5],
	[7, 8],
	[9, 10],
	[11, 12],
	[13, 14],
	[15, 16],
	[16, 17],
	[19, 20],
	[20, 21],
] as const) {
	const mutant = order.slice();
	const a = order.findIndex(([id]) => id === x),
		b = order.findIndex(([id]) => id === y);
	const left = order[a],
		right = order[b];
	ok(left && right);
	mutant[a] = right;
	mutant[b] = left;
	strictEqual(orderedResult(mutant, false), "sat\nsat", String(x));
}
console.log(
	"Compiled valuation and posting select the earliest active failure across 21 sites",
);
const expiry = holes.get("$expiry"),
	sort = holes.get("$sort"),
	valid = kernelTerms.get("validAt");
ok(expiry && sort && valid);
const lotOrder = read("LotOrder.smt2")
	.replace("@expiry", emit(expiry))
	.replace("@sort", emit(sort))
	.replace("@valid", valid)
	.replace("@forever", String(unboundedExpiry));
strictEqual(check(lotOrder), "sat\nunsat\nsat\nsat\nsat");
for (const [from, to] of [
	[String(unboundedExpiry), "8589934590"],
	[emit(sort), "(- b a)"],
	[emit(expiry), "stamp"],
	[valid, "(and (<= a t) (<= t b))"],
	["(and (= cmp 0) before)", "false"],
] as const)
	strictEqual(check(lotOrder.replace(from, to)).split("\n")[1], "sat", from);
const modelSource = ts.createSourceFile(
	"scenario.mts",
	read("scenario.mts"),
	ts.ScriptTarget.ESNext,
	true,
);
const comparisons: ts.Node[] = [];
const deadlines: ts.Node[] = [];
function collectExpiry(node: ts.Node) {
	if (
		ts.isCallExpression(node) &&
		node.expression.getText() === "records" &&
		node.arguments.length > 1
	) {
		strictEqual(node.arguments.length, 2);
		const fn = node.arguments[1];
		ok(fn);
		comparisons.push(fn);
	}
	if (ts.isPropertyAssignment(node) && node.name.getText() === "expires")
		deadlines.push(node.initializer);
	ts.forEachChild(node, collectExpiry);
}
collectExpiry(modelSource);
for (const [nodes, source] of [
	[
		comparisons,
		"(a,b)=>(a.expires??unboundedExpiry)-(b.expires??unboundedExpiry)",
	],
	[deadlines, "lifetime?at+lifetime:unboundedExpiry"],
] as const) {
	strictEqual(nodes.length, 1);
	const first = nodes[0],
		statement = parse(source).statements[0];
	ok(first && statement && ts.isExpressionStatement(statement));
	bind(statement.expression, first, new Map());
}
console.log(
	"Lot expiry, availability and stable spending order agree over uint32 dates and lifetimes",
);

for (const name of ["account", "__proto__", "toString", "constructor", "0"]) {
	const values = new Map([[name, "amount"]]);
	const presence = new Map([[name, "existsHere"]]);
	const empty = new Map<string, string>();
	const report = Object.fromEntries([[name, "17"]]);
	const emptyReport = {};
	const tests = [
		[
			recordMatches(values, report, presence),
			"(and existsHere (= amount reported))",
		],
		[recordMatches(values, emptyReport, presence), "(not existsHere)"],
		[recordMatches(empty, emptyReport, presence), "(not existsHere)"],
		[recordMatches(empty, report, presence), "false"],
		[recordMatches(empty, { [name]: "0" }, presence), "false"],
		[recordMatches(values, report), "(= amount reported)"],
		[recordMatches(values, emptyReport), "false"],
		[recordMatches(empty, report), "false"],
	] as const;
	const model = `(set-logic QF_LRA)
 (declare-const existsHere Bool)(declare-const amount Real)(declare-const prefix Bool)(declare-const reported Real)
 (check-sat)
 (assert (not (and ${tests.map(([actual, expected]) => `(= (and prefix ${actual.replaceAll("17.0", "reported")}) (and prefix ${expected}))`).join(" ")})))
 (check-sat)`;
	strictEqual(check(model), "sat\nunsat", name);
	for (const [from, to] of [
		["(not existsHere)", "true"],
		["(= amount reported)", "true"],
	] as const)
		strictEqual(check(model.replace(from, to)), "sat\nsat", from);
}
const scenarioModule = parse(read("scenario.mts"));
const scenarioBody = scenarioModule.statements.find(
	(s) => ts.isFunctionDeclaration(s) && s.name?.text === "scenario",
);
ok(scenarioBody && ts.isFunctionDeclaration(scenarioBody) && scenarioBody.body);
const lookupBody = scenarioBody.body.statements.find(
	(s) => ts.isFunctionDeclaration(s) && s.name?.text === "read",
);
const lookupPattern = parse(`function read(ref:string,guard:string):string {
if(ref==="at")return decimal(at);
if(ref==="total")return cash;
if(ref==="subtotal")return subtotal;
const [tag,...rest]=ref.split(":");
const key=rest.join(":");
if(!rest.length&&checkAmount(ref).ok)return decimal(ref);
if(key)switch(tag){
case "meter":if(meters.has(key))return meters.get(key)??"0";break;
case "balance":return balance(key);
case "paid":return paid.get(key)??"0.0";
case "line":return line.get(key)??"0.0";
case "count":return counts.get(key)??"0.0";
case "var":p.requireTerm(implies(guard,defined.get(key)??"false"));return vars.get(key)??"0.0";
}
p.requireTerm(\`(not \${guard})\`);
return "0.0";
}`).statements[0];
ok(lookupBody && lookupPattern);
bind(lookupPattern, lookupBody, new Map());
const replayProof = read("ReferenceReplay.smt2")
	.replace("@split", reference)
	.replace("@operand", resolution);
strictEqual(
	check(replayProof),
	"sat\nunsat\nsat\nsat\nsat\nunsat\nsat\nsat\nunsat\nsat\nsat\nunsat\nsat\nsat\nsat\nsat",
);
for (const [from, to, index] of [
	["(ite separator 1 0)", "0", 5],
	['(ite separator ":" token)', '""', 5],
	["(> parts 0)", "(> parts 1)", 5],
	["(str.++ first token)", "first", 5],
	["(or (not guard) typed", "(or false typed", 11],
	["(ite named row 0.0)", "0.0", 11],
	["(and scalar valid) literalValue", "(and scalar valid) timestamp", 11],
	["(not (or (= index 1) (= index 6)))", "(not (= index 1))", 11],
	['(and (distinct key "") (> index 0))', "(> index 0)", 11],
] as const)
	strictEqual(
		check(replayProof.replace(from, to)).split("\n")[index],
		"sat",
		from,
	);
console.log(
	"Reference replay preserves guarded values and definedness across every namespace and separator",
);
const predicates = scenarioBody.body.statements.find(
	(s) => ts.isFunctionDeclaration(s) && s.name?.text === "matches",
);
const template = parse(`function matches(tests:Predicate[]=[],guard="true"){
let valid=guard;
for(const test of tests){
const op={lt:$lt,le:$le,eq:$eq,ne:$ne,ge:$ge,gt:$gt,}[test.relation];
valid=p.term(all(valid,\`(\${op} \${read(test.left, valid)} \${read(test.right, valid)})\`,),"Bool",);
}
return valid;
}`).statements[0];
ok(template && predicates);
const relations = new Map<string, ts.Node>();
bind(template, predicates, relations);
const orderLine = proof.match(/^\(define-fun ord .*$/m)?.[0];
const foldLine = eligibility.match(
	/^\(define-fun fold \(\) Answer\s+\(ite .*$/m,
)?.[0];
ok(orderLine && foldLine);
strictEqual(relations.size, 6);
for (const [id, op] of relations) {
	ok(
		ts.isStringLiteral(op) &&
			["<", "<=", "=", "distinct", ">=", ">"].includes(op.text),
	);
	const name = "impl_" + id.slice(1);
	const comparison = lines.find((line) =>
		line.actual.startsWith("(define-fun " + name + " "),
	)?.actual;
	ok(comparison);
	const relationProof: string = read("PredicateReplay.smt2")
		.replace("@order", orderLine)
		.replace("@fold", foldLine)
		.replace("@condition", name)
		.replace("@runtime", comparison)
		.replace("@relation", op.text);
	const unequal = id === "$eq" ? "unsat" : "sat";
	const equal = ["$le", "$eq", "$ge"].includes(id) ? "sat" : "unsat";
	strictEqual(
		check(relationProof),
		`unsat\nsat\nsat\n${unequal}\n${equal}\nsat`,
		name,
	);
	for (const [from, to] of [
		["(permitted active knownLeft)", "true"],
		["(permitted active knownRight)", "knownRight"],
		["(and accepted (permitted", "(and true (permitted"],
		["(= left replayLeft)", "true"],
		["(= right replayRight)", "true"],
		[`(${op.text} replayLeft replayRight)`, "true"],
		["(and active (", "(and true ("],
	] as const)
		strictEqual(
			check(relationProof.replace(from, to)).split("\n")[0],
			"sat",
			from,
		);
}
console.log(
	"All six predicate operators preserve short-circuit guards and reached operand failures in replay",
);
const assessment = scenarioBody.body.statements.find(
	(s) => ts.isFunctionDeclaration(s) && s.name?.text === "assess",
);
const assessGrammar = parse(`function assess(spec:Valuation,guard:string){
const get=(ref:string)=>read(ref,guard);
let value=get(spec.quantity),delta="0.0";
if($uses){
 const rate=plan.tariffs?.find((r)=>$matches);
 if($missing)p.requireTerm(\`(not \${guard})\`);
 else {
 p.requireTerm(implies(guard,tariffDomain(rate)));
 const baseline=$defaultBase?decimal(rate.baseline):get(spec.baseline);
 p.requireTerm(implies(guard,\`(and (>= \${value} 0) (>= \${baseline} 0))\`),);
 delta=p.term(tariff(rate,value,baseline));value=delta;
 }
}else if($noRate)p.requireTerm(\`(not \${guard})\`);
const adjusted=valuationTerms(value,spec,get,(x)=>p.bounded(x,guard),);
p.requireTerm(implies(guard,adjusted.allowed));
value=adjusted.result;
if(spec.multiple!==undefined)p.requireTerm(implies(guard,\`(> \${decimal(spec.multiple)} 0)\`));
else if(spec.rounding)p.requireTerm(\`(not \${guard})\`);
return {amount:p.bounded(quantize(value,spec),guard),delta};
}`).statements[0];
ok(assessment && assessGrammar);
const rateNodes = new Map<string, ts.Node>();
bind(assessGrammar, assessment, rateNodes);
let rateProof = read("RateLookup.smt2");
for (const id of ["requested", "unusable", "negative", "orphan"])
	rateProof = rateProof.replaceAll("@" + id, valuationGuard(id));
bindings.set("rate", "(>= replayIndex 0)");
bindings.set("r.dimension", "dimension");
for (const [key, node] of rateNodes) {
	bindings.set("spec.tariff", key === "$matches" ? "requestedKey" : "tariff");
	rateProof = rateProof.replaceAll("@" + key.slice(1), emit(node));
}
strictEqual(check(rateProof), "unsat\nsat\nsat\nsat\nunsat\nsat\nsat\nsat");
for (const [from, to, slot] of [
	["(= dimension requestedKey)", "true", 0],
	["(store lastIndex dimension size)", "lastIndex", 0],
	["(= first last)", "true", 0],
	["(=> active quantityRead)", "quantityRead", 4],
	["(>= replayIndex 0)", "true", 4],
	["(=> active rateDomain)", "true", 4],
	["(>= certificateBase 0)", "true", 4],
	["(=> (and active baseline) baselineRead)", "true", 4],
	["base named", "named base", 4],
	["replayed 0.0", "quantity 0.0", 4],
] as const)
	strictEqual(
		check(rateProof.replace(from, to)).split("\n")[slot],
		"sat",
		from,
	);
console.log(
	"Unique named tariff lookup, baseline selection and inactive valuation guards agree in journal and replay",
);
const openingPattern = parse(
	'for(const g of plan.balances??[])lots=append(lots,{...g,left:decimal(g.amount),exists:"true"});',
).statements[0];
const openingReplay = scenarioBody.body.statements.find(
	(n) =>
		ts.isForOfStatement(n) && n.expression.getText() === "plan.balances ?? []",
);
ok(openingPattern && openingReplay);
bind(openingPattern, openingReplay, new Map());
const accruePattern = parse(
	"export function accrue(assets,asset,value){assets.set(asset,add(assets.get(asset)??zero,value));}",
).statements[0];
const accrueFn = parse(read("../dist/funding.js")).statements.find(
	(n) => ts.isFunctionDeclaration(n) && n.name?.text === "accrue",
);
ok(accruePattern && accrueFn);
bind(accruePattern, accrueFn, new Map());
const balancesPattern = parse(`function balance(key:string){
let total="0.0";
for(const l of records(lots))if(l.asset===key&&windowAt(l,at))total=p.term(sum([total,l.left]));
return total;
}
function present(key:string){
let found="false";
for(const l of records(lots))if(l.asset===key&&windowAt(l,at))found=p.term(any([found,l.exists]),"Bool");
return found;
}`);
for (const item of balancesPattern.statements) {
	ok(ts.isFunctionDeclaration(item));
	const fn = scenarioBody.body.statements.find(
		(s) => ts.isFunctionDeclaration(s) && s.name?.text === item.name?.text,
	);
	ok(fn);
	bind(item, fn, new Map());
}
const windowFn = parse(read("terms.mts")).statements.find(
	(s) => ts.isFunctionDeclaration(s) && s.name?.text === "windowAt",
);
ok(windowFn && ts.isFunctionDeclaration(windowFn) && windowFn.body);
const expectedWindow = parse(
	"{return time>=(w.starts??0)&&time<(w.expires??Infinity);}",
).statements[0];
ok(expectedWindow);
bind(expectedWindow, windowFn.body, new Map());
const lotPrefix = lotOrder.split("(check-sat)")[0];
ok(lotPrefix);
ok(lotPrefix.includes("(define-fun visible"));
const assets = new Map([["key", "total"]]);
const existence = new Map([["key", "present"]]);
const balanceReplay =
	lotPrefix.replace("QF_LIA", "ALL") +
	read("BalanceReplay.smt2")
		.replace("@left", choose("existsHere", "amount"))
		.replace("@present", any(["priorExists", "existsHere"]))
		.replace("@total", sum(["prior", "left"]))
		.replace(
			"@reported",
			recordMatches(assets, { key: "17" }, existence).replace("17.0", "seen"),
		)
		.replace("@absent", recordMatches(assets, {}, existence));
strictEqual(check(balanceReplay), "unsat\nsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(<= start later)", "true"],
	["(ite grant start 0)", "0"],
	["(< later model)", "(<= later model)"],
	["(ite existsHere amount 0.0)", "amount"],
	["(or false priorExists existsHere)", "(or priorExists (> left 0))"],
	["(+ 0.0 prior left)", "left"],
	["(not present)", "true"],
	["(= total seen)", "true"],
] as const)
	strictEqual(
		check(balanceReplay.replace(from, to)).split("\n")[0],
		"sat",
		from,
	);
console.log(
	"Commercial balance references and receipts agree for every account across active, skipped, exhausted and expired lots",
);
const replayRulePattern = parse(`function active(rule:CommercialRule){
return (windowAt(rule,at)&&(rule.cycleSeconds===undefined||$phaseTest));
}
function eligible(rule:CommercialRule,guard:string){
return matches(rule.conditions,rule.limit?all(guard,\`(< \${counts.get(rule.id)??"0"} \${rule.limit})\`):guard,);
}`);
const ruleExpressions = new Map<string, ts.Node>();
for (const fn of replayRulePattern.statements) {
	ok(ts.isFunctionDeclaration(fn));
	const found = scenarioBody.body.statements.find(
		(s) => ts.isFunctionDeclaration(s) && s.name?.text === fn.name?.text,
	);
	ok(found);
	bind(fn, found, ruleExpressions);
}
const phaseTest = ruleExpressions.get("$phaseTest");
ok(phaseTest);
const remainder = "(mod (- stamp start) cycle)";
const phaseGuard = emit(phaseTest);
ok(phaseGuard.includes(remainder) && emit(cycle).includes(remainder));
const limitField = read("../data-models/calculator.cue").match(
	/^\s*limit\?:\s*(.*)$/m,
);
strictEqual(limitField?.[1], "uint32 & >0");
const windowPrefix = eligibility.split("(push)\n(assert (not (and")[0];
ok(windowPrefix);
ok(windowPrefix.includes("(define-fun eligible"));
const windowReplay =
	windowPrefix +
	read("EligibilityReplay.smt2")
		.replace("@phase", phaseGuard.replace(remainder, "phase"))
		.replace("@under", all("guard", "(< used limit)"));
strictEqual(check(windowReplay), "unsat\nsat\nunsat\nsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(< phase duration)", "(<= phase duration)"],
	["(and true guard (< used limit))", "guard"],
	["(and true guard (< used limit))", "(< used limit)"],
	["(< stamp end)", "(<= stamp end)"],
	["(>= stamp first)", "(> stamp first)"],
	["(=> linked (distinct fold error))", "(distinct fold error)"],
] as const)
	strictEqual(
		check(windowReplay.replaceAll(from, to)).split("\n")[2],
		"sat",
		from,
	);
console.log(
	"Compiled rule windows, cycle endpoints and count ceilings select the same guarded predicates as replay",
);
const termFunctions = parse(
	ts.transpileModule(read("terms.mts"), {
		compilerOptions: {
			target: ts.ScriptTarget.ESNext,
			module: ts.ModuleKind.ESNext,
		},
	}).outputText,
);
const recordHelper = termFunctions.statements.find(
	(n) => ts.isFunctionDeclaration(n) && n.name?.text === "recordMatches",
);
ok(recordHelper);
bind(
	parse(`export function recordMatches(values,reported,present=new Map()){
 const keys=new Set([...values.keys(),...present.keys(),...Object.keys(reported),]);
 return all(Array.from(keys,(key)=>{
 const exists=present.get(key)??String(values.has(key));
 if(!Object.hasOwn(reported,key))return \`(not \${exists})\`;
 const value=values.get(key);
 if(value===undefined)return "false";
 return all(exists,equal(value,decimal(reported[key]??"")));
 }));
}`),
	parse(recordHelper.getText()),
	new Map(),
);
const fieldComparison = recordMatches(
	new Map([["probe", "amount"]]),
	{ probe: "17" },
	new Map([["probe", "existsHere"]]),
).replace("17.0", "reported");
const recordProof = read("RecordReplay.smt2").replace(
	"@equal",
	fieldComparison,
);
strictEqual(check(recordProof), `unsat${"\nsat".repeat(6)}`);
for (const [from, to] of [
	["(store keys item true)", "keys"],
	["(ite fromPresence flag fromValues)", "fromValues"],
	["(or fromValues fromPresence fromReport)", "(or fromPresence fromReport)"],
	["(or fromValues fromPresence fromReport)", "(or fromValues fromReport)"],
	["(or fromValues fromPresence fromReport)", "(or fromValues fromPresence)"],
	["(not existsHere)", "true"],
	["(= amount reported)", "true"],
	["(and previous (ite listed", "(and true (ite listed"],
] as const)
	strictEqual(check(recordProof.replace(from, to)).split("\n")[0], "sat", from);
console.log(
	"Record key union preserves explicit presence, absent values and every extra or missing field",
);
