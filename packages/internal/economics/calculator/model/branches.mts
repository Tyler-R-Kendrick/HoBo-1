import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { parse } from "./bind.mts";
import { recordsProof } from "./record.mts";
import type { Schema } from "./schema.mts";
import { structure } from "./structure.mts";

export type RecordConstraints = {
	title: string;
	fields: string[];
	required: string[];
	ranges: Map<string, string>;
};
function disjunction(n: ts.Expression): string[] {
	if (ts.isParenthesizedExpression(n)) return disjunction(n.expression);
	if (
		ts.isBinaryExpression(n) &&
		n.operatorToken.kind === ts.SyntaxKind.BarBarToken
	)
		return [...disjunction(n.left), ...disjunction(n.right)];
	return [n.getText()];
}
function rejection(block: ts.Statement) {
	ok(
		ts.isBlock(block) &&
			(block.statements.length === 2 ||
				(block.statements.length === 3 &&
					block.statements[2]?.getText() === "break;")),
		block.getText().slice(0, 90),
	);
	const [diagnostic, exit] = block.statements;
	ok(diagnostic && /^validate\d+\.errors = \[/.test(diagnostic.getText()));
	ok(
		exit &&
			ts.isReturnStatement(exit) &&
			exit.expression?.kind === ts.SyntaxKind.FalseKeyword,
	);
}
function numeric(block: ts.Statement, field: string) {
	ok(ts.isBlock(block));
	const first = block.statements[0];
	ok(first && ts.isVariableStatement(first));
	strictEqual(first.declarationList.declarations.length, 1);
	ok(first.declarationList.flags & ts.NodeFlags.Let);
	const local = first.declarationList.declarations[0];
	ok(local && /^data\d+$/.test(local.name.getText()));
	strictEqual(local.initializer?.getText(), `data.${field}`);
	const name = local.name.getText();
	const last = block.statements.at(-1);
	ok(
		last &&
			ts.isVariableStatement(last) &&
			last.declarationList.declarations[0]?.name.getText() === "valid0",
	);
	type Scope = Map<string, string>;
	function predicate(expr: ts.Expression, scope: Scope) {
		const term = expr
			.getText()
			.replaceAll(new RegExp(`\\b${name}\\b`, "g"), "x");
		if (term === '(typeof x == "number") && (isFinite(x))') return "number";
		if (
			term ===
			'!(((typeof x == "number") && (!(x % 1) && !isNaN(x))) && (isFinite(x)))'
		)
			return "(not (and number (is_int x)))";
		function lookup(id: string) {
			const value = scope.get(id);
			ok(value, id);
			return value;
		}
		const snapshot = /^errors === (_errs\d+)$/.exec(term)?.[1];
		if (snapshot) return `(= errors ${lookup(snapshot)})`;
		if (/^valid\d+$/.test(term)) return lookup(term);
		const match = /^x (>=|<=|>|<) (\d+) \|\| isNaN\(x\)$/.exec(term);
		ok(match, term);
		return `(${match[1]} x ${match[2]})`;
	}
	function branch(s: ts.Statement, scope: Scope): string {
		if (ts.isBlock(s)) {
			if (s.statements.some(ts.isReturnStatement)) {
				rejection(s);
				return "false";
			}
			const nested = new Map(scope);
			return `(and true ${s.statements.map((child) => branch(child, nested)).join(" ")})`;
		}
		if (ts.isVariableStatement(s)) {
			if (s === first) return "true";
			strictEqual(s.declarationList.declarations.length, 1);
			for (const d of s.declarationList.declarations) {
				const id = d.name.getText(),
					value = d.initializer?.getText();
				if (/^_errs\d+$/.test(id)) {
					strictEqual(value, "errors");
					ok(s.declarationList.flags & ts.NodeFlags.Const);
					ok(!scope.has(id));
					scope.set(id, "errors");
				} else {
					const test = /^(_errs\d+) === errors$/.exec(value ?? "");
					ok(
						/^valid\d+$/.test(id) && test?.[1] && scope.has(test[1]),
						s.getText(),
					);
					strictEqual(s.declarationList.flags & ts.NodeFlags.BlockScoped, 0);
					const comparison = `(= ${scope.get(test[1])} errors)`;
					scope.set(id, comparison);
					if (s === last) return comparison;
				}
			}
			return "true";
		}
		ok(ts.isIfStatement(s), s.getText());
		return `(ite ${predicate(s.expression, scope)} ${branch(s.thenStatement, new Map(scope))} ${s.elseStatement ? branch(s.elseStatement, new Map(scope)) : "true"})`;
	}
	return branch(block, new Map());
}
function guardControls() {
	for (const body of [
		"if (data0 > 7 || isNaN(data0)) {var valid1 = _errs1 === errors;} if (valid1) {}",
		"if (errors === _errs1) {const _errs2 = errors;} if (errors === _errs2) {}",
		"if (errors === _errs1) {} {const _errs2 = errors;} if (errors === _errs2) {}",
		"var valid2 = _errs1 === errors;",
		"var valid0 = _errs1 === errors; var valid2 = _errs1 === errors;",
	]) {
		const suffix = body.startsWith("if")
			? " var valid0 = _errs1 === errors;"
			: "";
		const source = parse(
			`{let data0 = data.amount; const _errs1 = errors; ${body}${suffix}}`,
		);
		const block = source.statements[0];
		ok(block);
		throws(() => numeric(block, "amount"), body);
	}
}
export function verifyBranches(
	tree: ts.SourceFile,
	records: Map<string, RecordConstraints>,
	inventory: Map<string, Schema>,
) {
	guardControls();
	const graph = structure(tree, inventory);
	const acceptance = recordsProof(inventory);
	const pending = new Set(records.keys());
	const constraints: string[] = [];
	let count = 0;
	for (const fn of tree.statements) {
		if (!ts.isFunctionDeclaration(fn) || !fn.body) continue;
		const fields = new Map<string, ts.Statement>();
		let required: string[] | undefined;
		let keys: string[] | undefined;
		function walk(n: ts.Node) {
			if (ts.isIfStatement(n)) {
				const text = n.expression.getText();
				const match = /^data\.(\w+) !== undefined$/.exec(text);
				if (match?.[1]) {
					ok(!fields.has(match[1]));
					fields.set(match[1], n.thenStatement);
				}
				if (text.includes("missing0 = ")) {
					ok(!required);
					required = disjunction(n.expression).map((term) => {
						const m =
							/^\(data\.(\w+) === undefined\) && \(missing0 = "(\w+)"\)$/.exec(
								term,
							);
						ok(m?.[1] && m[1] === m[2], term);
						return m[1];
					});
					rejection(n.thenStatement);
				}
				if (text.startsWith("!") && text.includes("key0")) {
					ok(!keys && ts.isPrefixUnaryExpression(n.expression));
					const ref =
						/^!\(func\d+\.call\((schema\d+)\.properties, key0\)\)$/.exec(text);
					if (ref?.[1]) {
						const constraintsForKey = records.get(ref[1]);
						ok(constraintsForKey);
						keys = constraintsForKey.fields;
					} else
						keys = disjunction(n.expression.operand).map((term) => {
							const m = /^key0 === "(\w+)"$/.exec(term);
							ok(m?.[1], term);
							return m[1];
						});
					rejection(n.thenStatement);
				}
			}
			ts.forEachChild(n, walk);
		}
		walk(fn.body);
		if (!fields.size && !keys && !required) continue;
		ok(keys);
		const sorted = [...fields.keys()].sort();
		deepStrictEqual([...keys].sort(), sorted);
		const matches = [...records].filter(
			([, r]) => r.fields.join(",") === sorted.join(","),
		);
		strictEqual(matches.length, 1, sorted.join(","));
		const entry = matches[0];
		ok(entry);
		const [key, record] = entry;
		pending.delete(key);
		graph.record(fn, record.title, fields);
		acceptance.record(record.title, [...fields.keys()], required ?? []);
		deepStrictEqual((required ?? []).sort(), record.required);
		for (const [field, spec] of record.ranges) {
			const block = fields.get(field);
			ok(block);
			const term = numeric(block, field);
			constraints.push(`(push)(assert (distinct ${term} (and number ${spec})))(check-sat)(pop)
 (push)(assert (and number ${spec} ${term}))(check-sat)(pop)
 (push)(assert (and (not number) (not ${term})))(check-sat)(pop)`);
		}
		count++;
	}
	strictEqual(pending.size, 0);
	graph.finish();
	acceptance.finish();
	ok(constraints.length);
	const output = execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:45"], {
		input: [
			"(declare-const errors Int)(declare-const number Bool)(declare-const x Real)",
			...constraints,
		].join("\n"),
		encoding: "utf8",
	});
	strictEqual(
		output.trim(),
		"unsat\nsat\nsat\n".repeat(constraints.length).trim(),
	);
	console.log(
		count,
		"object branches and",
		constraints.length,
		"emitted numeric predicates checked",
	);
}
