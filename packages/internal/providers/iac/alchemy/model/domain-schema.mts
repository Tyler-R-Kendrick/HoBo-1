import { ok, strictEqual } from "node:assert/strict";
import ts from "typescript";
export function properties(node: ts.Node | undefined) {
	ok(node && ts.isObjectLiteralExpression(node));
	const result = new Map<string, ts.Expression>();
	for (const property of node.properties) {
		ok(ts.isPropertyAssignment(property) && ts.isIdentifier(property.name));
		ok(!result.has(property.name.text));
		result.set(property.name.text, property.initializer);
	}
	return result;
}
export function contract(file: ts.SourceFile, name: string, kind: string) {
	const declarations = file.statements.filter(
		(s): s is ts.ClassDeclaration =>
			ts.isClassDeclaration(s) && s.name?.text === name,
	);
	strictEqual(declarations.length, 1);
	const base = declarations[0]?.heritageClauses?.[0]?.types[0]?.expression;
	ok(base && ts.isCallExpression(base));
	strictEqual(base.expression.getText(), kind);
	strictEqual(base.arguments[0]?.getText(), JSON.stringify(name));
	return properties(base.arguments[1]);
}
export function members(expr: ts.Expression | undefined) {
	ok(expr && ts.isArrayLiteralExpression(expr));
	return expr.elements.map((e) => e.getText());
}
export function receiptFields(node: ts.Node | undefined) {
	return new Map(
		[...properties(node)].map(([key, value]) => [key, value.getText()]),
	);
}
export function schemaValue(file: ts.SourceFile, key: string) {
	const values = file.statements.filter(
		(s): s is ts.VariableStatement =>
			ts.isVariableStatement(s) &&
			s.declarationList.declarations[0]?.name.getText() === key,
	);
	strictEqual(values.length, 1, key);
	const expr = values[0]?.declarationList.declarations[0]?.initializer;
	ok(expr && ts.isCallExpression(expr), key);
	return expr;
}
