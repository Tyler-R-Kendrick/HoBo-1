import { ok, strictEqual } from "node:assert/strict";
import ts from "typescript";
export const parse = (body: string) =>
	ts.createSourceFile(
		"program.js",
		body,
		ts.ScriptTarget.ES2022,
		true,
		ts.ScriptKind.JS,
	);
export function bind(
	grammar: ts.Node,
	implementation: ts.Node,
	holes: Map<string, ts.Node>,
) {
	if (ts.isIdentifier(grammar) && grammar.text.startsWith("$")) {
		ok(!holes.has(grammar.text));
		holes.set(grammar.text, implementation);
		return;
	}
	strictEqual(implementation.kind, grammar.kind, implementation.getText());
	const children = implementation.getChildren();
	const pattern = grammar.getChildren();
	strictEqual(children.length, pattern.length);
	if (!children.length)
		strictEqual(implementation.getText(), grammar.getText());
	for (const [i, part] of pattern.entries()) {
		const child = children[i];
		ok(child);
		bind(part, child, holes);
	}
}

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
export const tree = parse(
	readFileSync(new URL("../dist/approved-move.js", import.meta.url), "utf8"),
);
export function body(name: string) {
	const found = tree.statements.filter(
		(s) => ts.isFunctionDeclaration(s) && s.name?.text === name,
	);
	const fn = found[0];
	ok(
		found.length === 1 &&
			fn &&
			ts.isFunctionDeclaration(fn) &&
			fn.body &&
			!fn.asteriskToken &&
			!fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword),
		name,
	);
	return fn.body.statements;
}
export function capture(pattern: string, statements: readonly ts.Statement[]) {
	const template = parse(pattern);
	const holes = new Map<string, ts.Node>();
	strictEqual(template.statements.length, statements.length);
	for (const [i, n] of template.statements.entries()) {
		const statement = statements[i];
		ok(statement);
		bind(n, statement, holes);
	}
	return (key: string) => {
		const node = holes.get(`$${key}`);
		ok(node, key);
		return node;
	};
}
const operators = new Map(
	Object.entries({
		"&&": "and",
		"||": "or",
		">": ">",
		"<": "<",
		">=": ">=",
		"<=": "<=",
		"===": "=",
		"!==": "distinct",
		"-": "-",
		"+": "+",
	}),
);
export function translate(vars: Record<string, string>) {
	const names = new Map(Object.entries(vars));
	const intermediate = new Set<string>();
	function lift(n: ts.Node): string {
		const atom = names.get(n.getText());
		if (atom) return atom;
		if (ts.isParenthesizedExpression(n)) return lift(n.expression);
		if (ts.isConditionalExpression(n))
			return `(ite ${lift(n.condition)} ${lift(n.whenTrue)} ${lift(n.whenFalse)})`;
		if (
			ts.isPrefixUnaryExpression(n) &&
			n.operator === ts.SyntaxKind.ExclamationToken
		)
			return `(not ${lift(n.operand)})`;
		if (ts.isCallExpression(n)) {
			ok(
				!n.questionDotToken &&
					n.expression.getText() === "Math.max" &&
					n.arguments.length === 2,
			);
			const [x, y] = n.arguments.map(lift);
			return `(ite (> ${x} ${y}) ${x} ${y})`;
		}
		ok(ts.isBinaryExpression(n), n.getText());
		const op = operators.get(n.operatorToken.getText());
		ok(op);
		const term = `(${op} ${lift(n.left)} ${lift(n.right)})`;
		if (op === "+" || op === "-") intermediate.add(term);
		return term;
	}
	return Object.assign(lift, {
		bounds: () =>
			`(and true ${Array.from(intermediate, (x) => `(<= (- 9007199254740991) ${x} 9007199254740991)`).join(" ")})`,
	});
}
export function solve(source: string, expected: string) {
	strictEqual(
		execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:15"], {
			input: source,
			encoding: "utf8",
		}).trim(),
		expected,
	);
}
