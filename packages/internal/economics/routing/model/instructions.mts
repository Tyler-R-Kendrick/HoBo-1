import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";

export const semantics = Object.freeze({
	plus: "(+ a b)",
	times: "(* a b)",
	peak: "(ite (< a b) b a)",
	within: "(ite (> a b) 0 1)",
	equal: "(ite (distinct a b) 0 1)",
});
function run(program: string) {
	return execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:60"], {
		input: program,
		encoding: "utf8",
	}).trim();
}
const operators = new Map([
	["&&", "and"],
	["||", "or"],
	[">=", ">="],
	["<", "<"],
	["+", "+"],
	["*", "*"],
	[">", ">"],
	["<=", "<="],
	["===", "="],
]);
const parameters =
	"voters population epoch oldEpoch lag rpo now until oldFailed fenced restored".split(
		" ",
	);
const searchNames = "c x y z prefix width digit seen size found".split(" ");
function emit(node: ts.Expression): string {
	if (
		ts.isPrefixUnaryExpression(node) &&
		node.operator === ts.SyntaxKind.ExclamationToken
	)
		return `(not ${emit(node.operand)})`;
	if (ts.isParenthesizedExpression(node)) return emit(node.expression);
	if (
		ts.isIdentifier(node) &&
		["a", "b", ...parameters, ...searchNames].includes(node.text)
	)
		return node.text;
	if (ts.isBigIntLiteral(node) && /^[0123]n$/.test(node.getText()))
		return node.getText()[0] ?? "";
	if (ts.isConditionalExpression(node))
		return `(ite ${emit(node.condition)} ${emit(node.whenTrue)} ${emit(node.whenFalse)})`;
	if (ts.isBinaryExpression(node)) {
		const op = operators.get(node.operatorToken.getText());
		ok(op);
		return `(${op} ${emit(node.left)} ${emit(node.right)})`;
	}
	throw new Error(node.getText());
}
let promotion:
	| { parameters: readonly string[]; definition: string }
	| undefined;
export function verifyPromotion() {
	verifyInstructions();
	ok(promotion);
	return promotion;
}
let verified: readonly string[] | undefined;
export function verifyInstructions() {
	if (verified) return verified;
	const file = ts.createSourceFile(
		"kernel.js",
		readFileSync(new URL("../dist/kernel.js", import.meta.url), "utf8"),
		ts.ScriptTarget.ES2022,
		true,
		ts.ScriptKind.JS,
	);
	const remaining = new Map(Object.entries(semantics));
	for (const fn of file.statements) {
		ok(
			ts.isFunctionDeclaration(fn) &&
				fn.name &&
				fn.body &&
				fn.body.statements.length === 1 &&
				!fn.asteriskToken &&
				fn.modifiers?.every((m) => m.kind === ts.SyntaxKind.ExportKeyword),
		);
		strictEqual(fn.parameters.map((x) => x.getText()).join(","), "a,b");
		const statement = fn.body.statements[0];
		ok(statement && ts.isReturnStatement(statement) && statement.expression);
		const name = fn.name.text,
			denotation = remaining.get(name);
		ok(denotation);
		remaining.delete(name);
		const compiled = emit(statement.expression);
		strictEqual(
			run(`(set-logic QF_NIA)
 (declare-const a Int)(declare-const b Int)
 (define-fun actual () Int ${compiled})
 (define-fun spec () Int ${denotation})
 (push)(assert (distinct actual spec))(check-sat)(pop)
 (assert (distinct (+ actual 1) spec))(check-sat)`),
			"unsat\nsat",
			name,
		);
	}
	strictEqual(remaining.size, 0);
	const proof = readFileSync(
		new URL("Transition.smt2", import.meta.url),
		"utf8",
	);
	strictEqual(run(proof), "sat\nunsat");
	for (const term of [
		"(>= lag 0) (<= lag rpo)",
		"(> (* voters 2) population)",
		"(>= now until)",
		"(> epoch oldEpoch)",
	]) {
		ok(proof.includes(term));
		strictEqual(run(proof.replace(term, "true")), "sat\nsat");
	}

	const recovery = ts.createSourceFile(
		"recovery.js",
		readFileSync(new URL("../dist/recovery.js", import.meta.url), "utf8"),
		ts.ScriptTarget.ES2022,
		true,
		ts.ScriptKind.JS,
	);
	strictEqual(recovery.statements.length, 1);
	const guard = recovery.statements[0];
	ok(
		guard &&
			ts.isFunctionDeclaration(guard) &&
			guard.name?.text === "mayPromote" &&
			guard.body &&
			guard.body.statements.length === 1 &&
			!guard.asteriskToken &&
			guard.modifiers?.every((m) => m.kind === ts.SyntaxKind.ExportKeyword),
	);
	strictEqual(
		guard.parameters.map((x) => x.getText()).join(" "),
		parameters.join(" "),
	);
	const ret = guard.body.statements[0];
	ok(ret && ts.isReturnStatement(ret) && ret.expression);
	const definition = emit(ret.expression);
	const declarations = proof.slice(0, proof.indexOf("(check-sat)"));
	const difference = (term: string) =>
		run(`${declarations}
 (assert (distinct promote ${term}))
 (check-sat)`);
	strictEqual(difference(definition), "unsat");
	strictEqual(difference("false"), "sat");
	strictEqual(difference("true"), "sat");

	const functions = new Map([
		["dominates", "a b c x y z"],
		["appendDigit", "prefix width digit"],
		["outcome", "seen size found"],
	]);
	const source = ts.createSourceFile(
		"search.js",
		readFileSync(new URL("../dist/search.js", import.meta.url), "utf8"),
		ts.ScriptTarget.ES2022,
		true,
		ts.ScriptKind.JS,
	);
	const defs = source.statements.map((fn) => {
		ok(
			ts.isFunctionDeclaration(fn) &&
				fn.name &&
				fn.body &&
				fn.body.statements.length === 1 &&
				!fn.asteriskToken &&
				fn.modifiers?.every((m) => m.kind === ts.SyntaxKind.ExportKeyword),
		);
		const name = fn.name.text,
			args = fn.parameters.map((x) => x.getText());
		strictEqual(args.join(" "), functions.get(name));
		functions.delete(name);
		const r = fn.body.statements[0];
		ok(r && ts.isReturnStatement(r) && r.expression);
		return (
			"(define-fun " +
			name +
			" (" +
			args.map((a) => `(${a} ${a === "found" ? "Bool" : "Int"})`).join("") +
			") " +
			(name === "dominates" ? "Bool" : "Int") +
			" " +
			emit(r.expression) +
			")"
		);
	});
	strictEqual(functions.size, 0);
	const searchProof = readFileSync(
		new URL("Search.smt2", import.meta.url),
		"utf8",
	).replace(
		"(declare-const a Int)",
		`${defs.join("\n")}\n(declare-const a Int)`,
	);
	strictEqual(run(searchProof), "sat\nunsat");
	for (const [term, mutant] of [
		["(dominates a b c x y z)", "true"],
		["(outcome seen size found)", "3"],
		["(appendDigit prefix width digit)", "0"],
	] as const) {
		strictEqual(run(searchProof.replaceAll(term, mutant)), "sat\nsat");
	}

	promotion = Object.freeze({
		parameters: Object.freeze([...parameters]),
		definition,
	});
	verified = Object.freeze(defs);
	return verified;
}
