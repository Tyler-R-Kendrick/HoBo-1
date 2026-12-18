import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { capture, parse } from "./placement-binding.mts";

const decimal = parse(
	readFileSync(new URL("../dist/decimal.js", import.meta.url), "utf8"),
);
const kernel = parse(
	readFileSync(new URL("../dist/kernel.js", import.meta.url), "utf8"),
);
function select(file: ts.SourceFile, name: string) {
	return file.statements.filter(
		(s) => ts.isFunctionDeclaration(s) && s.name?.text === name,
	);
}
capture(
	`export function roundDecimalToMultiple(value,multiple,mode){
 if(multiple.coefficient<=0n)return undefined;
 const numerator=value.coefficient*powerOfTen(multiple.scale);
 const denominator=multiple.coefficient*powerOfTen(value.scale);
 const multiples=roundRatio(numerator,denominator,mode);
 return normalize(multiples*multiple.coefficient,multiple.scale);
}`,
	select(decimal, "roundDecimalToMultiple"),
);
capture(
	`function roundRatio(numerator,denominator,mode){
 const n=denominator<0n?-numerator:numerator;
 const d=denominator<0n?-denominator:denominator;
 return(n/d+roundingOffset(n%d,d,mode==="ceil"?0n:mode==="floor"?1n:2n));
}`,
	select(decimal, "roundRatio"),
);
const offset = capture(
	`export function roundingOffset(r,d,mode){
 return mode===0n?r>0n?1n:0n:mode===1n?r<0n?-1n:0n:$half?1n:2n*r<=-d?-1n:0n;
}`,
	select(kernel, "roundingOffset"),
)("half");
ok(
	ts.isBinaryExpression(offset) &&
		offset.left.getText() === "2n * r" &&
		offset.right.getText() === "d",
);
const relation = offset.operatorToken.getText();
ok([">=", ">", "<", "<="].includes(relation));
capture(
	`function powerOfTen(exponent){return 10n**BigInt(exponent);}
function normalize(coefficient,scale){
 if(coefficient===0n)return {coefficient:0n,scale:0};
 let normalizedCoefficient=coefficient;
 let normalizedScale=scale;
 while(normalizedScale>0&&normalizedCoefficient%10n===0n){
 normalizedCoefficient/=10n;
 normalizedScale-=1;
 }
 return {coefficient:normalizedCoefficient,scale:normalizedScale};
}`,
	decimal.statements.slice(3, 5),
);
capture(
	'export function formatDecimal(value){const negative=value.coefficient<0n;const digits=(negative?-value.coefficient:value.coefficient).toString().padStart(value.scale+1,"0");const integer=value.scale===0?digits:digits.slice(0,-value.scale);const fraction=value.scale===0?"":`.${digits.slice(-value.scale)}`;return `${negative?"-":""}${integer}${fraction}`;}',
	select(decimal, "formatDecimal"),
);
const rows = [
	"(set-logic QF_LIA)(declare-const x Int)(declare-const y Int)(assert (and (>= x 0)(>= y 0)))",
];
const expected: string[] = [];
function check(assumption: string, claim: string, answer = "unsat") {
	rows.push(
		`(push)(assert ${assumption})(check-sat)(assert (not ${claim}))(check-sat)(pop)`,
	);
	expected.push("sat", answer);
}
const pow = (scale: number) => 10n ** BigInt(scale);
function rounded(scale: number, minor: number, guard: string) {
	const d = pow(scale),
		m = pow(minor),
		factor = pow(72 - scale),
		unit = pow(72 - minor);
	return `(let ((n (* x ${m}))(d ${d})(raw (* x ${factor}))(u ${unit}))
 (let ((q (div n d))(r (mod n d)))
 (let ((actual (+ q (ite (${guard} (* 2 r) d) 1 0))))
 (and (>= actual 0) (= actual (div (+ (* 2 raw) u) ${2n * unit}))
 (<= (- (* actual ${2n * unit}) u) (* 2 raw)) (< (* 2 raw) (+ (* actual ${2n * unit}) u))))))`;
}
for (let minor = 0; minor <= 4; minor++) {
	for (let scale = 0; scale <= 72; scale++)
		check("true", rounded(scale, minor, relation));
	check("true", rounded(minor + 1, minor, ">"), "sat");
	for (let a = 0; a <= minor; a++) {
		if (a > 0)
			check(
				"(= (mod x 10) 0)",
				`(= (* x ${pow(minor - a)}) (* (div x 10) ${pow(minor - a + 1)}))`,
			);
		for (let b = 0; b <= minor; b++) {
			const canonical = (v: string, s: number) =>
				s === 0 ? "true" : `(distinct (mod ${v} 10) 0)`;
			check(
				`(and ${canonical("x", a)} ${canonical("y", b)})`,
				`(= (= (* x ${pow(minor - a)}) (* y ${pow(minor - b)})) (and (= x y) (= ${a} ${b})))`,
			);
		}
	}
}
const output = execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
	input: rows.join("\n"),
	encoding: "utf8",
})
	.trim()
	.split("\n");
strictEqual(output.length, expected.length);
for (const [i, answer] of expected.entries())
	strictEqual(output[i], answer, rows[1 + Math.floor(i / 2)]);
console.log(
	expected.length / 2,
	"placement minor-unit, normalization and canonical tie obligations with halfway mutations",
);
