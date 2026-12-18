import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { bind, parse } from "./bind.mts";

const read = (file: string) =>
	readFileSync(new URL(file, import.meta.url), "utf8");
const holes = new Map<string, ts.Node>();
bind(
	parse(`import { parseAmount } from "./_generated/cue/data_models/parse.js";
import { addDecimal, DECIMAL_ZERO, formatDecimal, } from "./decimal.js";
import { affordable, freeRemaining, midpoint, payable, takeAvailable, } from "./kernel.js";
import { amount } from "./rates.js";
function wireDecimal(value) {
    if (!Number.isFinite(value) || value < 0)
        throw new Error("invalid allocation quantity");
    const [coefficient = "", exponentText = "0"] = value.toString().split("e");
    const [whole = "", fraction = ""] = coefficient.split(".");
    const scale = fraction.length - Number(exponentText);
    return {
        coefficient: BigInt(\`\${whole}\${fraction}\`) * 10n ** BigInt(Math.max(0, -scale)),
        scale: Math.max(scale, 0),
    };
}
function units(value, scale) {
    return value.coefficient * 10n ** BigInt($exponent);
}
function project(bound, divisor = 1n) {
    const view = new DataView(new ArrayBuffer(8));
    const read = (bits) => {
        view.setBigUint64(0, bits);
        return view.getFloat64(0);
    };
    const fits = (number) => {
        const value = wireDecimal(number);
        const scale = Math.max(bound.scale, value.scale);
        return affordable(units(value, scale), divisor, units(bound, scale));
    };
    if (divisor === 1n) {
        const exact = Number(formatDecimal(bound));
        if (Number.isFinite(exact)) {
            const value = wireDecimal(exact);
            const scale = Math.max(value.scale, bound.scale);
            if (units(value, scale) === units(bound, scale))
                return exact;
        }
    }
    let low = 0n;
    let high = 0x7ff0000000000000n;
    while ($guard) {
        const mid = midpoint(low, high);
        if ($chosen)
            low = mid;
        else
            high = mid;
    }
    const result = read(low);
    if (!fits(result) || (high < 0x7ff0000000000000n && fits(read(high))))
        throw new RangeError("invalid allocation projection");
    return result;
}
export function divideDecimalAtMost(value, divisor) {
    if (!Number.isFinite(value) ||
        value < 0 ||
        value > Number.MAX_SAFE_INTEGER ||
        !Number.isSafeInteger(divisor) ||
        divisor < 1)
        throw new Error("invalid allocation conversion");
    return project(wireDecimal(value), BigInt(divisor));
}
function allocate(available, consumed, duration) {
    const scale = consumed.reduce((max, item) => Math.max(max, item.scale), Math.max(available.scale, duration.scale));
    const used = consumed.reduce((sum, item) => $used, 0n);
    const free = freeRemaining(units(available, scale), used);
    return {
        free: { coefficient: free, scale },
        reserved: {
            coefficient: takeAvailable(free, units(duration, scale)),
            scale,
        },
    };
}
function bill(duration, reserved, rate) {
    const scale = Math.max(duration.scale, reserved.scale);
    const divisor = 10n ** BigInt(scale);
    return payable(units(duration, scale), units(reserved, scale), rate, divisor);
}
function exact(text) {
    return amount(parseAmount(text));
}
export function allocationQuoteExact(available, consumed, minutes, price) {
    const duration = exact(minutes);
    const rate = exact(price);
    if (rate.scale !== 0)
        throw new RangeError("expected an integer allocation price");
    const { free, reserved } = allocate(exact(available), consumed.map(exact), duration);
    return {
        free: formatDecimal(addDecimal(free, DECIMAL_ZERO)),
        reservedFree: formatDecimal(addDecimal(reserved, DECIMAL_ZERO)),
        paid: bill(duration, reserved, rate.coefficient).toString(),
    };
}
export function allocationQuote(available, consumed, minutes, price) {
    if (!Number.isSafeInteger(price) || price < 0)
        throw new Error("invalid allocation price");
    const duration = wireDecimal(minutes);
    const { free, reserved } = allocate(wireDecimal(available), consumed.map(wireDecimal), duration);
    const reservedFree = project(reserved);
    const paid = bill(duration, wireDecimal(reservedFree), BigInt(price));
    if (paid > BigInt(Number.MAX_SAFE_INTEGER))
        throw new RangeError("unsafe settlement cost");
    return { free: project(free), reservedFree, paid: Number(paid) };
}
`),
	parse(read("../dist/allocation.js")),
	holes,
);
bind(
	parse(`import { addDecimal, divideDecimal, formatDecimal, maxDecimal, minDecimal, multiplyDecimal, parseDecimal, subtractDecimal, DECIMAL_ZERO as zero, } from "./decimal.js";
export function difference(candidate, baseline, clamp = false) {
    const delta = subtractDecimal(candidate, baseline);
    return clamp ? maxDecimal(delta, zero) : delta;
}
export function prorate(consumed, acquisition, face) {
    return divideDecimal(multiplyDecimal(consumed, acquisition), face);
}
export function settle(line, available, basis = zero) {
    const consumed = $consumed;
    return {
        consumed,
        remaining: $balance,
        billed: $unpaid,
        effective: $effective,
        dueNow: $due,
    };
}
const EXPLICIT_CONVERSIONS = $conversions;
export function convertUnits(value, source, target) {
    const quantity = parseDecimal(value);
    if (!quantity ||
        !source ||
        !target ||
        source.includes("->") ||
        target.includes("->"))
        return undefined;
    if (source === target)
        return formatDecimal(quantity);
    const factor = parseDecimal(EXPLICIT_CONVERSIONS.find(([from,to])=>from===source&&to===target)?.[2] ?? "");
    return factor && formatDecimal(multiplyDecimal(quantity, factor));
}
`),
	parse(read("../dist/settlement.js")),
	holes,
);
const conversions = holes.get("$conversions");
ok(conversions && ts.isArrayLiteralExpression(conversions));
const factors = new Map<string, bigint>(
	Object.entries({
		byte: 1n,
		GB: 1000000000n,
		GiB: 2n ** 30n,
		MB: 1000000n,
		MiB: 2n ** 20n,
		second: 1n,
		minute: 60n,
		hour: 3600n,
		token: 1n,
		kTok: 1000n,
		MTok: 1000000n,
	}),
);
const keys = new Set(
	"GB->byte GiB->byte MB->byte MiB->byte GB->GiB GiB->GB minute->second hour->second hour->minute MTok->token token->MTok kTok->token token->kTok".split(
		" ",
	),
);
const laws: string[] = [];
const names = Array.from(factors.keys());
function pairTest(source: string, target: string) {
	const a = names.indexOf(source) + 1,
		b = names.indexOf(target) + 1;
	ok(a && b);
	return `(and (= source ${a}) (= target ${b}))`;
}
const runtimeRows: string[] = [];
const supported = Array.from(keys, (k) => {
	const [a, b] = k.split("->");
	ok(a && b);
	return pairTest(a, b);
});
for (const pair of conversions.elements) {
	ok(ts.isArrayLiteralExpression(pair) && pair.elements.length === 3);
	const [src, dst, decimal] = pair.elements;
	ok(
		src &&
			dst &&
			decimal &&
			ts.isStringLiteral(src) &&
			ts.isStringLiteral(dst) &&
			ts.isStringLiteral(decimal),
	);
	const source = src.text,
		target = dst.text;
	ok(keys.delete(`${source}->${target}`) && /^\d+(\.\d+)?$/.test(decimal.text));
	runtimeRows.push(`(ite ${pairTest(source, target)} (* x ${decimal.text}) `);
	const a = factors.get(source),
		b = factors.get(target);
	ok(a && b);
	laws.push(`(= (* x ${a}) (* x ${decimal.text} ${b}))`);
}
strictEqual(keys.size, 0);
holes.delete("$conversions");
const atoms = new Map(
	Object.entries({
		high: "high",
		low: "low",
		"1n": "1",
		"fits(read(mid))": "fits",
		scale: "scale",
		"value.scale": "original",
		sum: "sum",
		"units(item, scale)": "item",
		"line.billed": "billed",
		available: "available",
		consumed: "consumed",
		"line.effective": "effective",
		basis: "basis",
		"line.dueNow": "due",
	}),
);
const ops = new Map(
	Object.entries({
		"+": "+",
		"-": "-",
		">": ">",
		addDecimal: "+",
		subtractDecimal: "-",
		minDecimal: "minimum",
		difference: "residual",
	}),
);
function emit(n: ts.Node): string {
	const atom = atoms.get(n.getText());
	if (atom) return atom;
	if (ts.isBinaryExpression(n)) {
		const op = ops.get(n.operatorToken.getText());
		ok(op);
		return `(${op} ${emit(n.left)} ${emit(n.right)})`;
	}
	ok(ts.isCallExpression(n));
	const op = ops.get(n.expression.getText());
	ok(op);
	const [a, b, clamp] = n.arguments;
	ok(a && b);
	if (op === "residual")
		ok(clamp?.kind === ts.SyntaxKind.TrueKeyword && n.arguments.length === 3);
	else strictEqual(n.arguments.length, 2);
	return `(${op} ${emit(a)} ${emit(b)})`;
}
const terms = [...holes].map(([key, n]) => {
	const type = ["$guard", "$chosen"].includes(key)
		? "Bool"
		: ["$exponent", "$used"].includes(key)
			? "Int"
			: "Real";
	return `(define-fun impl_${key.slice(1)} () ${type} ${emit(n)})`;
});
const proof = read("Units.smt2")
	.replace("; compiled", terms.join("\n"))
	.replace("; conversions", laws.join("\n"));
function check(text: string) {
	return execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:45"], {
		input: text,
		encoding: "utf8",
	}).trim();
}
strictEqual(check(proof), "sat\nunsat");
for (const law of laws)
	strictEqual(
		check(proof.replace(law, law.replace("(* x ", "(* 2 x "))),
		"sat\nsat",
	);
for (const term of terms) {
	const mutant = term.replace(
		/(Int|Real|Bool) (.*)\)$/,
		(_, type, v) => `${type} (${type === "Bool" ? "not" : "+ 1"} ${v}))`,
	);
	strictEqual(check(proof.replace(term, mutant)), "sat\nsat", term);
}
console.log(
	laws.length,
	"unit conversions, reservation and settlement laws passed",
);
const comparison = parse(
	ts.transpileModule(read("verify-comparison.mts"), {
		compilerOptions: {
			target: ts.ScriptTarget.ESNext,
			module: ts.ModuleKind.ESNext,
		},
	}).outputText,
);
const verifier = comparison.statements.find(
	(n) => ts.isFunctionDeclaration(n) && n.name?.text === "convert",
);
const pattern = parse(`function convert(item,target){
const source=item.unit;
if([source,target].some((u)=>u.includes("->")))return;
if(source===target)return decimal(item.quantity);
const ratios=$rows;
for(const [from,to,numerator,denominator] of ratios)
if(source===from&&target===to)return \`(/ (* \${decimal(item.quantity)} \${decimal(numerator)}) \${decimal(denominator)})\`;
return;
}`).statements[0];
ok(verifier && pattern);
const entries = new Map<string, ts.Node>();
bind(pattern, verifier, entries);
const rows = entries.get("$rows");
ok(rows && ts.isArrayLiteralExpression(rows));
const replayRows: string[] = [];
for (const row of rows.elements) {
	ok(ts.isArrayLiteralExpression(row) && row.elements.length === 4);
	const [src, dst, num, den] = row.elements;
	ok(
		src &&
			dst &&
			num &&
			den &&
			ts.isStringLiteral(src) &&
			ts.isStringLiteral(dst) &&
			ts.isNumericLiteral(num) &&
			ts.isNumericLiteral(den),
	);
	for (const n of [num, den])
		ok(Number.isSafeInteger(Number(n.text)) && Number(n.text) > 0);
	replayRows.push(
		`(ite ${pairTest(src.text, dst.text)} (/ (* x ${num.text}.0) ${den.text}.0) `,
	);
}
function lookup(table: string[]) {
	return table.join("") + "(- 1.0)" + ")".repeat(table.length);
}
function unitsProof(runtime: string[], replay: string[]) {
	return read("UnitLookup.smt2")
		.replace("@size", String(names.length))
		.replace("@runtime", lookup(runtime))
		.replace("@replay", lookup(replay))
		.replace("@supported", `(or ${supported.join(" ")})`);
}
const lookupProof = unitsProof(runtimeRows, replayRows);
strictEqual(check(lookupProof), "unsat\nsat\nsat\nsat\nsat\nsat");
for (const [i] of replayRows.entries())
	strictEqual(
		check(
			unitsProof(
				runtimeRows,
				replayRows.filter((_, j) => i !== j),
			),
		).split("\n")[0],
		"sat",
	);
for (const [from, to] of [
	["(ite refused", "(ite false"],
	["(ite (= source target) x", "(ite (= source target) 0.0"],
	["(= target 1)", "true"],
] as const)
	strictEqual(check(lookupProof.replace(from, to)).split("\n")[0], "sat", from);
