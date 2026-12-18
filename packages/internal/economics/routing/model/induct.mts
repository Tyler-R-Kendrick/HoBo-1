import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { semantics } from "./instructions.mts";
import { bind, parse, read } from "./syntax.mts";
import { verifyTape } from "./tape.mts";

let verified = false;
export function verifyRegisters() {
	if (verified) return;
	verifyTape();
	const code = parse(read("../dist/program.js"));
	const ops = Object.keys(semantics);
	const builders = ops
		.map((name) => `${name}(a,b){return this.put({op:$${name},a,b});}`)
		.join("\n");
	const grammar =
		parse(`import { equal, peak, plus, times, within } from "./kernel.js";
import { Tape } from "./tape.js";
const kernel={plus,times,peak,within,equal};
export class Program {
 code=new Tape();widths=new Tape();
 put(i){return this.code.push(i);}
 literal(x){return this.put({op:"literal",value:BigInt(x)});}
 input(width){return this.put({op:"input",width,slot:this.widths.push(width)});}
 ${builders}
 sum(xs){return xs.reduce((a,b)=>this.$sum(a,b),this.literal($zero));}
 all(xs){return xs.reduce((a,b)=>this.$all(a,b),this.literal($one));}
 not(x){return this.$not(x,this.literal($false));}
}
export function interpret(code,algebra){
const registers=new Tape();
function read(index){
const value=registers.get(index);
if(value===undefined)throw new RangeError($readError);
return value;
}
for(const i of code){
if(i.op==="literal")registers.push(algebra.literal(i.value));
else if(i.op==="input")registers.push(algebra.input(i.slot,i.width));
else registers.push(algebra[i.op](read(i.$left),read(i.$right)));
}
return read;
}
export function evaluate(code,choices){
return interpret(code,{
...kernel,
literal:(value)=>value,
input(slot,width){
const x=choices.find((entry)=>entry.slot===String(slot))?.digit??0;
if(!Number.isInteger(x)||x<0||x>=width)throw new RangeError($choiceError);
return BigInt(x);
},
});
}`);
	const holes = new Map<string, ts.Node>();
	bind(grammar, code, holes);
	function prop(id: string) {
		const value = holes.get(`$${id}`);
		ok(value && ts.isIdentifier(value));
		return value.text;
	}
	function num(id: string) {
		const value = holes.get(`$${id}`);
		ok(value && ts.isNumericLiteral(value) && /^[01]$/.test(value.text));
		return value.text;
	}
	for (const id of ["readError", "choiceError"]) {
		const value = holes.get(`$${id}`);
		ok(value && ts.isStringLiteral(value));
	}
	const functions = new Map(Object.entries(semantics));
	function apply(name: string, a: string, b: string) {
		const expr = functions.get(name);
		ok(expr);
		return `(let ((a ${a})(b ${b})) ${expr})`;
	}
	const operand = (name: string) => {
		const which = prop(name);
		ok(which === "a" || which === "b");
		return `(select actual ${which === "a" ? "left" : "right"})`;
	};
	strictEqual(prop("left"), "a");
	strictEqual(prop("right"), "b");
	const lines = [read("Induction.smt2")];
	const answers: string[] = [];
	function step(condition: string, expr: string, spec: string) {
		lines.push(`(push)(assert ${condition})(check-sat)
(push)(assert (not (extendsAt ${expr} ${spec})))(check-sat)(pop)
(assert (not (extendsAt (+ 1 ${expr}) ${spec})))(check-sat)(pop)`);
		answers.push("sat", "unsat", "sat");
	}
	for (const leaf of ["constant", "inputDigit"]) {
		step("(= n 0)", leaf, leaf);
		step("(> n 0)", leaf, leaf);
	}
	for (const name of ops) {
		const op = holes.get(`$${name}`);
		ok(op && ts.isStringLiteral(op));
		step(
			"binary",
			apply(op.text, operand("left"), operand("right")),
			apply(name, "(select expected left)", "(select expected right)"),
		);
	}
	step("true", num("zero"), "0");
	step("true", num("one"), "1");
	step(
		"binary",
		apply(prop("sum"), operand("left"), operand("right")),
		"(+ (select expected left) (select expected right))",
	);
	step(
		"binary",
		apply(prop("all"), operand("left"), operand("right")),
		"(* (select expected left) (select expected right))",
	);
	step(
		"binary",
		apply(prop("not"), "(select actual left)", num("false")),
		"(ite (= (select expected left) 0) 1 0)",
	);
	const output = execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:60"], {
		input: lines.join("\n"),
		encoding: "utf8",
	});
	deepStrictEqual(output.trim().split(/\s+/), answers);
	verified = true;
}
