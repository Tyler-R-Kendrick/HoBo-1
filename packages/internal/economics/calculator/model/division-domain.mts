import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { bind, parse } from "./bind.mts";

const read = (file: string) =>
	readFileSync(new URL(file, import.meta.url), "utf8");
const holes = new Map<string, ts.Node>();
function statements(
	file: string,
	name: string,
	index: number,
	pattern: string,
) {
	const found: ts.Block[] = [];
	function visit(node: ts.Node) {
		if (ts.isFunctionDeclaration(node) && node.name?.text === name && node.body)
			found.push(node.body);
		ts.forEachChild(node, visit);
	}
	visit(parse(read(`../dist/${file}.js`)));
	strictEqual(found.length, 1);
	for (const [offset, part] of parse(pattern).statements.entries()) {
		const actual = found[0]?.statements[index + offset];
		ok(actual);
		bind(part, actual, holes);
	}
}
statements("decimal", "divideDecimal", 0, "if ($division) return undefined;");
statements(
	"decimal",
	"roundDecimalToMultiple",
	0,
	"if ($round) return undefined;",
);
statements(
	"rates",
	"amount",
	1,
	'if (!parsed || $negative) throw new RangeError("invalid nonnegative amount");',
);
statements(
	"rates",
	"incrementalRate",
	2,
	`
const per=amount(rate.per);
const bands=$bands;
if ($rate || bands[0]?.from.coefficient !== 0n)
 throw new RangeError("expected positive rate basis and first band at zero");
if (rate.mode === "package"){
 const band = bands[0];
 if(bands.length !== 1 || band.flat.coefficient !== 0n) throw new RangeError("package requires a single price");
 const start=packageCost(before,per,band.price,"ceil");
 const end=packageCost(after,per,band.price,"ceil");
 if(!start || !end) throw new RangeError("invalid package size");
 return subtractDecimal(end,start);
}`,
);
statements(
	"rates",
	"packageCost",
	0,
	`
const rounded=roundDecimalToMultiple(quantity,size,mode);
if (!rounded) return undefined;
const packages=divideDecimal(rounded,size);
return packages && multiplyDecimal(packages,price);`,
);
statements(
	"journal",
	"value",
	4,
	`
const basis=read(spec.per ?? "1");
if($basis)throw new RangeError("nonpositive denominator");`,
);
statements(
	"journal",
	"value",
	10,
	"result=adjust(result,spec.per !== undefined,basis,deduction,spec.minimum !== undefined,low,spec.maximum !== undefined,high);",
);
statements(
	"interpreter",
	"adjust",
	0,
	`
const quotient=divide ? divideDecimal(gross,basis) : gross;
if(quotient === undefined) throw new RangeError("undefined quantity ratio");`,
);
statements(
	"risk",
	"quotient",
	0,
	`
const result=divideDecimal(value,divisor);
if(!result)throw new RangeError("undefined risk ratio");`,
);
statements(
	"risk",
	"assess",
	3,
	"const mass=$total - (request.confidenceBps ?? $default);",
);
statements(
	"risk",
	"assess",
	14,
	"const unit=$missing ? undefined : quotient(expected,units);",
);
statements(
	"risk",
	"assess",
	17,
	`
return {vector,cost:scaled(score),units:scaled(units),risk:{
expected:fmt(mul(expected,amount("0.0001"))),
worst:fmt(worst),percentile:fmt(percentile),
tail:fmt(quotient(tail,integer(BigInt(mass)))),
breachBps:breach,perOutcome:unit && fmt(unit),
},};`,
);
function guard(key: string, from: string, to: string) {
	const node = holes.get(`$${key}`);
	ok(node && ts.isBinaryExpression(node));
	strictEqual(node.left.getText(), from);
	strictEqual(node.right.getText(), "0n");
	const operator = new Map([
		["===", "="],
		["<", "<"],
		["<=", "<="],
	]).get(node.operatorToken.getText());
	ok(operator);
	return `(${operator} ${to} 0)`;
}
function literal(key: string) {
	const node = holes.get(`$${key}`);
	ok(node && ts.isNumericLiteral(node) && /^\d+$/.test(node.getText()));
	return node.getText();
}
const request = read("../data-models/calculator.cue")
	.split("#CommercialRequest: {")[1]
	?.split("\n}")[0];
const rank = request?.match(/^\s*confidenceBps\?:\s*int & >=(\d+) & <(\d+)$/m);
ok(rank?.[1] && rank[2]);
const terms = new Map(
	Object.entries({
		division: guard("division", "right.coefficient", "x"),
		round: guard("round", "multiple.coefficient", "x"),
		negative: guard("negative", "parsed.coefficient", "per"),
		rate: `(or ${guard("rate", "per.coefficient", "per")} (not firstZero))`,
		basis: guard("basis", "basis.coefficient", "basis"),
		missing: guard("missing", "units.coefficient", "units"),
		total: literal("total"),
		default: literal("default"),
		lower: rank[1],
		upper: rank[2],
	}),
);
function verify(replace?: string) {
	const input = read("DivisionDomain.smt2").replace(
		/@(\w+)/g,
		(_, key: string) => {
			const term = terms.get(key);
			ok(term);
			if (key !== replace) return term;
			return term.startsWith("(") ? `(not ${term})` : "0";
		},
	);
	return execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:15"], {
		input,
		encoding: "utf8",
	}).trim();
}
strictEqual(verify(), "unsat");
for (const name of terms.keys()) strictEqual(verify(name), "sat", name);
console.log(
	"Package, adjustment, unit and tail divisions preserve nonzero denominators",
);
