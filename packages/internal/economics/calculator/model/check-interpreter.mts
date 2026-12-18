import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";

const spec = readFileSync(
	new URL("./Interpreter.smt2", import.meta.url),
	"utf8",
);
const registers = [
	"total",
	"subtotal",
	"peak",
	"due",
	"paid",
	"lines",
	"variables",
	"lots",
	"counts",
];
const operations = [
	"begin",
	"close",
	"count",
	"charge",
	"refund",
	"credit",
	"debit",
	"consume",
	"set",
];
const primitives = [
	"DECIMAL_ZERO",
	"addDecimal",
	"divideDecimal",
	"multiplyDecimal",
	"subtractDecimal",
	"negateDecimal",
	"maxDecimal",
	"minDecimal",
	"decimalFromBigInt",
	"compareDecimal",
];
const parts = new Map([
	["i.kind", "op"],
	["i.key", "k"],
	["i.amount", "n"],
	["DECIMAL_ZERO", "0.0"],
]);
for (const field of registers) parts.set(`s.${field}`, `(${field} s)`);
const binary = new Map([
	["===", "="],
	["!==", "distinct"],
	[">", ">"],
	[">=", ">="],
	["||", "or"],
	["&&", "and"],
]);
function emit(
	node: ts.Expression,
	env: ReadonlyMap<string, string>,
	scales = false,
): string {
	const visit = (e: ts.Expression) => emit(e, env, scales);
	const text = node.getText();
	const atom = env.get(text);
	if (node.kind === ts.SyntaxKind.FalseKeyword) return "false";
	if (atom !== undefined) return atom;
	if (ts.isStringLiteral(node) && operations.includes(node.text))
		return node.text;
	if (ts.isParenthesizedExpression(node)) return visit(node.expression);
	if (ts.isConditionalExpression(node))
		return `(ite ${visit(node.condition)} ${visit(node.whenTrue)} ${visit(node.whenFalse)})`;
	if (ts.isBinaryExpression(node)) {
		const op = binary.get(node.operatorToken.getText());
		if (op) return `(${op} ${visit(node.left)} ${visit(node.right)})`;
		if (
			node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken &&
			node.right.getText() === "DECIMAL_ZERO" &&
			ts.isCallExpression(node.left)
		) {
			const call = node.left;
			if (
				ts.isPropertyAccessExpression(call.expression) &&
				call.expression.name.text === "get" &&
				call.arguments.length === 1 &&
				call.arguments[0]?.getText() === "i.key"
			)
				return `(readAt ${visit(call.expression.expression)} k)`;
		}
	}
	if (ts.isNewExpression(node) && text === "new Map()") return "blank";
	if (ts.isCallExpression(node)) {
		const fn = node.expression;
		if (
			ts.isPropertyAccessExpression(fn) &&
			fn.name.text === "set" &&
			ts.isNewExpression(fn.expression)
		) {
			const copy = fn.expression;
			const args = copy.arguments;
			const [key, val] = node.arguments;
			if (
				copy.expression.getText() === "Map" &&
				args?.length === 1 &&
				args[0] &&
				node.arguments.length === 2 &&
				key?.getText() === "i.key" &&
				val
			)
				return `(store ${visit(args[0])} k (present ${visit(val)}))`;
		}
		if (text === "decimalFromBigInt(1n)") return scales ? "0.0" : "1.0";
		const args = node.arguments.map(visit);
		const [a, b] = args;
		if (args.length === 1 && fn.getText() === "negateDecimal")
			return scales ? String(a) : `(- ${a})`;
		if (args.length === 2) {
			if (scales) {
				ok(
					[
						"addDecimal",
						"subtractDecimal",
						"minDecimal",
						"maxDecimal",
					].includes(fn.getText()),
					text,
				);
				return `(align ${a} ${b})`;
			}
			switch (fn.getText()) {
				case "multiplyDecimal":
					return `(* ${a} ${b})`;
				case "divideDecimal":
					return `(roundedRatio ${a} ${b})`;
				case "addDecimal":
					return `(+ ${a} ${b})`;
				case "subtractDecimal":
					return `(- ${a} ${b})`;
				case "minDecimal":
					return `(ite (< ${a} ${b}) ${a} ${b})`;
				case "maxDecimal":
					return `(ite (> ${a} ${b}) ${a} ${b})`;
				case "compareDecimal":
					return `(ite (= ${a} ${b}) 0 (ite (< ${a} ${b}) (- 1) 1))`;
			}
		}
	}
	if (ts.isNumericLiteral(node) && text === "0") return "0";
	if (ts.isObjectLiteralExpression(node)) {
		const values = new Map<string, string>();
		for (const field of node.properties) {
			ok(ts.isPropertyAssignment(field));
			const key = field.name.getText();
			ok(!values.has(key));
			values.set(key, visit(field.initializer));
		}
		if (values.has("action")) {
			const keys = ["valid", "action", "magnitude", "units", "converted"];
			deepStrictEqual([...values.keys()].sort(), keys.slice().sort());
			return `(posting ${keys.map((k) => values.get(k)).join(" ")})`;
		}
		deepStrictEqual([...values.keys()].sort(), [...registers].sort());
		return `(ledger ${registers.map((k) => values.get(k)).join(" ")})`;
	}
	throw new Error(`unsupported expression in executable interpreter: ${text}`);
}
function translate(source: string, upperBounds = false) {
	const file = ts.createSourceFile(
		"interpreter.js",
		source,
		ts.ScriptTarget.ES2022,
		true,
		ts.ScriptKind.JS,
	);
	const [imports, ...functions] = file.statements;
	ok(
		imports &&
			ts.isImportDeclaration(imports) &&
			ts.isStringLiteral(imports.moduleSpecifier),
	);
	strictEqual(imports.moduleSpecifier.text, "./decimal.js");
	const bindings = imports.importClause?.namedBindings;
	ok(bindings && ts.isNamedImports(bindings) && !imports.importClause?.name);
	deepStrictEqual(
		bindings.elements.map((e) => e.getText()).sort(),
		primitives.slice().sort(),
	);
	const definitions = new Map<string, string>();
	for (const fn of functions) {
		ok(ts.isFunctionDeclaration(fn) && fn.body && fn.name && !fn.asteriskToken);
		deepStrictEqual(
			fn.modifiers?.map((m) => m.kind),
			[ts.SyntaxKind.ExportKeyword],
		);
		const name = fn.name.text;
		const scales = upperBounds && name === "transition";
		ok(!definitions.has(name));
		const signature = new Map([
			["adjust", "gross divide basis deduction hasFloor low hasCap high"],
			[
				"lower",
				"requested rebate quantity lifetime currency foreign exchange fx",
			],
			["initial", ""],
			["transition", "s i"],
			["settled", "s"],
			["interpret", "s program"],
		]).get(name);
		strictEqual(fn.parameters.map((p) => p.getText()).join(" "), signature);
		const body = fn.body.statements;
		const last = body.at(-1);
		ok(last && ts.isReturnStatement(last) && last.expression);
		const env = new Map(parts);
		for (const k of parts.keys()) {
			if (k.startsWith("i.") && name !== "transition") env.delete(k);
			if (k.startsWith("s.") && name !== "transition" && name !== "settled")
				env.delete(k);
		}
		if (name === "adjust" || name === "lower")
			for (const p of fn.parameters) env.set(p.getText(), p.getText());
		for (const line of body.slice(0, -1)) {
			if (name === "adjust" && ts.isIfStatement(line)) {
				strictEqual(
					line.getText().replace(/\s+/g, " "),
					'if (quotient === undefined) throw new RangeError("undefined quantity ratio");',
				);
				ok(env.has("quotient"));
				continue;
			}
			ok(
				ts.isVariableStatement(line) &&
					line.declarationList.flags & ts.NodeFlags.Const,
			);
			const vars = line.declarationList.declarations;
			const v = vars[0];
			ok(vars.length === 1 && v && ts.isIdentifier(v.name) && v.initializer);
			const key = v.name.text;
			ok(
				!env.has(key) &&
					!primitives.includes(key) &&
					!["s", "i", "Map", "transition", "program"].includes(key),
			);
			env.set(key, emit(v.initializer, env, scales));
		}
		if (name === "interpret") {
			strictEqual(body.length, 1);
			strictEqual(last.expression.getText(), "program.reduce(transition, s)");
			definitions.set(name, "fold");
		} else definitions.set(name, emit(last.expression, env, scales));
	}
	strictEqual(definitions.size, 6);
	return definitions;
}
const source = readFileSync(
	new URL("../dist/interpreter.js", import.meta.url),
	"utf8",
);
const definitions = translate(source);
export const adjustmentTerm = definitions.get("adjust");
ok(adjustmentTerm);
const step = definitions.get("transition");
ok(step);
export const ledgerKernel = `${spec.slice(0, spec.indexOf("(declare-const s State)"))}(define-fun step ((s State)(op Op)(k Key)(n Real)) State ${step})`;
export const postingKernel = `${spec}
(define-fun step ((s State)(op Op)(k Key)(n Real)) State ${step})
(define-fun resolved () Resolved ${definitions.get("lower")})`;
const commands = [
	`(push)(assert sourceDomain)(assert (distinct lowered ${definitions.get("lower")}))(check-sat)(pop)`,
	`(push)(assert sourceDomain)(assert (distinct lowered ${translate(source.replace("multiplyDecimal(size, fx)", "addDecimal(size, fx)")).get("lower")}))(check-sat)(pop)`,
	`(push)(assert (> basis 0))(assert (<= low high))(assert (distinct adjusted ${definitions.get("adjust")}))(check-sat)(pop)`,
	`(push)(assert (> basis 0))(assert (> low high))(assert (not (and hasFloor hasCap)))(assert (distinct adjusted ${definitions.get("adjust")}))(check-sat)(pop)`,
	`(push)(assert (= refTail execTail))
 (assert (distinct (select refTail reference) (select execTail ${step})))(check-sat)(pop)`,
	`(push)(assert (= refTail execTail))(assert (distinct (select refTail reference) (select execTail s)))(check-sat)(pop)`,
	`(push)(assert (= op set))(assert (distinct adjusted ${translate(source.replace("subtractDecimal(quotient, deduction)", "addDecimal(quotient, deduction)")).get("adjust")}))(check-sat)(pop)`,
	"(check-sat)",
	`(push)(assert (distinct start ${definitions.get("initial")}))(check-sat)(pop)`,
	`(push)(assert (distinct (accepted s) ${definitions.get("settled")}))(check-sat)(pop)`,
	`(push)(assert (distinct reference ${definitions.get("transition")}))(check-sat)(pop)`,
];
const expected = [
	"unsat",
	"sat",
	"unsat",
	"unsat",
	"unsat",
	"sat",
	"sat",
	"sat",
	"unsat",
	"unsat",
	"unsat",
];
for (const kind of operations) {
	const mutated = source.replaceAll(
		`"${kind}"`,
		kind === "charge" ? '"refund"' : '"charge"',
	);
	const change = translate(mutated).get("transition");
	commands.push(
		`(push)(assert (= op ${kind}))(assert (distinct reference ${change}))(check-sat)(pop)`,
	);
	expected.push("sat");
}
const output = execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:20"], {
	input: spec + commands.join("\n"),
	encoding: "utf8",
});
deepStrictEqual(output.trim().split(/\s+/), expected);
console.log(
	"compiled interpreter initialization, posting translation, adjustment, transition, settlement and ordered fold verified",
);

const scaleStep = translate(source, true).get("transition");
ok(scaleStep);
const scaleProof =
	spec.slice(0, spec.indexOf("(declare-const s State)")) +
	readFileSync(new URL("./LedgerScale.smt2", import.meta.url), "utf8").replace(
		"@scaleStep",
		scaleStep,
	);
function verifyScale(input: string) {
	return execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
		encoding: "utf8",
		input,
	}).trim();
}
strictEqual(verifyScale(scaleProof), "sat\nunsat\nsat\nsat");
for (const [from, to] of [
	["(ite (> l r) l r)", "(+ l r)"],
	["(fits n)", "true"],
	["(boundedAt s probe)", "true"],
	["(boundedAt s k)", "true"],
] as const)
	strictEqual(
		verifyScale(scaleProof.replace(from, to)).split("\n")[1],
		"sat",
		from,
	);
console.log("Ledger scale induction covers all registers and arbitrary keys");
