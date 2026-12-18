import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type ts from "typescript";
import { bind, parse } from "./bind.mts";
import { verifyLanguage } from "./language.mts";

const read = (file: string) =>
	readFileSync(new URL(file, import.meta.url), "utf8");
const holes = new Map<string, ts.Node>();
bind(
	parse(`import { addAligned, cashFlow, compareAligned, peakAfter, product, roundingOffset, subtractAligned, takeAvailable, } from "./kernel.js";
const DECIMAL_PATTERN = $language;
const DIVISION_SCALE = $precision;
function powerOfTen(exponent) {
    return $base ** BigInt(exponent);
}
function normalize(coefficient, scale) {
    if (coefficient === 0n)
        return { coefficient: 0n, scale: 0 };
    let normalizedCoefficient = coefficient;
    let normalizedScale = scale;
    while (normalizedScale > 0 && normalizedCoefficient % $modulus === 0n) {
        normalizedCoefficient /= $divisor;
        normalizedScale -= $step;
    }
    return { coefficient: normalizedCoefficient, scale: normalizedScale };
}
export function parseDecimal(value) {
    if (!DECIMAL_PATTERN.test(value) || $forbidden.test(value)) {
        return undefined;
    }
    const negative = value.startsWith("-");
    const unsigned = negative ? value.slice(1) : value;
    const [integer = "", fraction = ""] = unsigned.split(".");
    const coefficient = BigInt(\`\${integer}\${fraction}\`) * (negative ? $minus : $plus);
    return normalize(coefficient, fraction.length);
}
export function decimalFromBigInt(value) {
    return { coefficient: value, scale: 0 };
}
export function formatDecimal(value) {
    const negative = value.coefficient < $threshold;
    const digits = (negative ? -value.coefficient : value.coefficient)
        .toString()
        .padStart(value.scale + $padding, "0");
    const integer = value.scale === 0 ? digits : digits.slice(0, -value.scale);
    const fraction = value.scale === 0 ? "" : \`.\${digits.slice(-value.scale)}\`;
    return \`\${negative ? "-" : ""}\${integer}\${fraction}\`;
}
function align(left, right) {
    const scale = $scale;
    return [
        left.coefficient * powerOfTen($left),
        right.coefficient * powerOfTen($right),
        scale,
    ];
}
export function compareDecimal(left, right) {
    const [leftCoefficient, rightCoefficient] = align(left, right);
    return Number(compareAligned(leftCoefficient, rightCoefficient));
}
export function addDecimal(left, right) {
    const [leftCoefficient, rightCoefficient, scale] = align(left, right);
    return normalize(addAligned(leftCoefficient, rightCoefficient), scale);
}
export function subtractDecimal(left, right) {
    const [leftCoefficient, rightCoefficient, scale] = align(left, right);
    return normalize(subtractAligned(leftCoefficient, rightCoefficient), scale);
}
export function multiplyDecimal(left, right) {
    return normalize(product(left.coefficient, right.coefficient), $product);
}
export function negateDecimal(value) {
    return { coefficient: -value.coefficient, scale: value.scale };
}
export function minDecimal(left, right) {
    const [a, b, scale] = align(left, right);
    return normalize(takeAvailable(a, b), scale);
}
export function maxDecimal(left, right) {
    const [a, b, scale] = align(left, right);
    return normalize(peakAfter(a, b), scale);
}
export function convertedCash(quantity, fx, kind) {
    if (quantity.coefficient < 0n || fx.coefficient <= 0n)
        throw new RangeError("invalid cash conversion");
    return normalize(cashFlow(quantity.coefficient, kind === "charge" ? 1n : -1n, fx.coefficient), quantity.scale + fx.scale);
}
function roundRatio(numerator, denominator, mode) {
    const n = denominator < 0n ? -numerator : numerator;
    const d = denominator < 0n ? -denominator : denominator;
    return (n / d +
        roundingOffset(n % d, d, mode === "ceil" ? 0n : mode === "floor" ? 1n : 2n));
}
export function divideDecimal(left, right) {
    if (right.coefficient === 0n)
        return undefined;
    const numerator = left.coefficient * powerOfTen($quotient);
    const denominator = right.coefficient * powerOfTen(left.scale);
    return normalize(roundRatio(numerator, denominator, "half-up"), DIVISION_SCALE);
}
export function roundDecimalToMultiple(value, multiple, mode) {
    if (multiple.coefficient <= 0n)
        return undefined;
    const numerator = value.coefficient * powerOfTen(multiple.scale);
    const denominator = multiple.coefficient * powerOfTen(value.scale);
    const multiples = roundRatio(numerator, denominator, mode);
    return normalize(multiples * multiple.coefficient, multiple.scale);
}
export const DECIMAL_ZERO = Object.freeze({
    coefficient: 0n,
    scale: 0,
});
`),
	parse(read("../dist/decimal.js")),
	holes,
);
const language = holes.get("$language"),
	forbidden = holes.get("$forbidden");
ok(language && forbidden);
verifyLanguage(language.getText(), forbidden.getText());
holes.delete("$language");
holes.delete("$forbidden");
const expressions = new Map([
	["Math.max(left.scale, right.scale)", "(ite (> l r) l r)"],
	["Math.min(left.scale, right.scale)", "(ite (< l r) l r)"],
	["scale - left.scale", "(- scale l)"],
	["scale - right.scale", "(- scale r)"],
	["left.scale + right.scale", "(+ l r)"],
	["right.scale + DIVISION_SCALE", "(+ r precision)"],
]);
const definitions = [...holes].map(([id, node]) => {
	const raw = node.getText();
	const expr = /^-?[0-9]+n?$/.test(raw)
		? raw.replace(/n$/, "").replace(/^-([0-9]+)$/, "(- $1)")
		: expressions.get(raw);
	ok(expr, raw);
	return `(define-fun ${id.slice(1)} () Int ${expr})`;
});
function check(script: string) {
	return execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
		encoding: "utf8",
		input: script,
	}).trim();
}
const proof = read("Normalization.smt2").replace(
	"; terms",
	definitions.join("\n"),
);
const alphabet = `${proof.split("(check-sat)")[0]}
(declare-const i Int)
(assert (and (>= c 0) (>= i 0)))
(define-fun code () Int (ite (and (> l 0) (= i split)) 46 (+ 48 digit)))
(assert (not (and (not negative) (> split 0)
(or (= code 46) (and (<= 48 code) (<= code 57))))))
(check-sat)`;
strictEqual(check(alphabet), "unsat");
strictEqual(check(alphabet.replace("46 (+ 48", "44 (+ 48")), "sat");
strictEqual(check(proof), "sat\nunsat");
for (const definition of definitions) {
	const faulty = definition.replace(/Int (.*)\)$/, "Int (+ 1 $1))");
	strictEqual(check(proof.replace(definition, faulty)), "sat\nsat", definition);
}
console.log(
	"Decimal normalization, scale alignment, product and division exponent laws proved",
);
const textProof =
	proof.slice(0, proof.indexOf("(check-sat)")).replace("QF_NIA", "ALL") +
	read("DecimalText.smt2");
strictEqual(
	check(textProof.replace("(=> (= c 0) (= width 1))", "true")).split("\n")[1],
	"sat",
);
export const decimalTextContext = textProof.slice(
	0,
	textProof.indexOf("(check-sat)"),
);
strictEqual(check(textProof), "sat\nunsat\nsat\nsat\nsat\nunsat\nsat");
for (const [from, to] of [
	["(< i split)", "(<= i split)"],
	["(- i zeros)", "i"],
	["(< i zeros) 0", "(< i zeros) 1"],
	["(ite (< j signWidth) 45", "(ite (< j signWidth) 43"],
	["(point j) 46", "(point j) 44"],
	["(- length signWidth split 1)", "(- length split 1)"],
	["(+ 48 (digitAt", "(+ 49 (digitAt"],
] as const)
	strictEqual(check(textProof.replace(from, to)).split("\n")[1], "sat", from);

export function normalizationConstant(name: "divisor" | "modulus" | "step") {
	const raw = holes.get("$" + name)?.getText();
	ok(raw && /^\d+n?$/.test(raw));
	return raw.replace(/n$/, "");
}
