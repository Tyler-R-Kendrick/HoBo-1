import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";

const model = readFileSync(
	new URL("./CommercialScope.smt2", import.meta.url),
	"utf8",
);
const source = ts.createSourceFile(
	"availability.js",
	readFileSync(new URL("../dist/availability.js", import.meta.url), "utf8"),
	ts.ScriptTarget.ES2022,
	true,
	ts.ScriptKind.JS,
);
const fn = source.statements.find(
	(n) =>
		ts.isFunctionDeclaration(n) && n.name?.text === "compareCommercialPricing",
);
ok(fn && ts.isFunctionDeclaration(fn) && fn.body);
const fields = new Map([
	["tenantId", "tenant"],
	["productId", "product"],
	["modelId", "model"],
	["providerId", "provider"],
	["providerAccountRef", "account"],
	["revision", "revision"],
]);
function operand(node: ts.Expression) {
	if (node.getText() === "tenantId") return "owner";
	if (node.getText() === "productId") return "service";
	ok(
		ts.isPropertyAccessExpression(node) &&
			node.expression.getText() === "scope",
	);
	const selector = fields.get(node.name.text);
	ok(selector);
	return `(${selector} candidate)`;
}
function predicate(node: ts.Expression): string {
	if (
		ts.isPrefixUnaryExpression(node) &&
		node.operator === ts.SyntaxKind.ExclamationToken
	)
		return `(not ${predicate(node.operand)})`;
	if (ts.isBinaryExpression(node)) {
		if (node.operatorToken.kind === ts.SyntaxKind.BarBarToken)
			return `(or ${predicate(node.left)} ${predicate(node.right)})`;
		if (node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken)
			return `(distinct ${operand(node.left)} ${operand(node.right)})`;
	}
	if (node.getText() === "validDeveloperScope(scope)")
		return "(shape candidate)";
	if (
		ts.isCallExpression(node) &&
		ts.isPropertyAccessExpression(node.expression) &&
		node.arguments.length === 1
	) {
		const arg = node.arguments[0];
		ok(arg);
		if (node.expression.getText() === "models.has")
			return `(distinct (select prior ${operand(arg)}) none)`;
		const items = node.expression.expression;
		if (
			ts.isArrayLiteralExpression(items) &&
			node.expression.name.text === "every" &&
			arg.getText() === "validName"
		)
			return `(and ${items.elements.map((e) => `(named ${operand(e)})`).join(" ")})`;
	}
	throw new Error(`unknown scope predicate ${node.getText()}`);
}
const loops = fn.body.statements.filter(ts.isForOfStatement);
strictEqual(loops.length, 2);
const [loop, coverage] = loops;
ok(loop && ts.isBlock(loop.statement) && coverage);
strictEqual(loop.initializer.getText(), "const scope");
strictEqual(loop.expression.getText(), "bindings");
strictEqual(coverage.initializer.getText(), "const plan");
strictEqual(coverage.expression.getText(), "request.plans");
strictEqual(coverage.statement.getText(), "binding(plan.id);");
const [test, write] = loop.statement.statements;
strictEqual(loop.statement.statements.length, 2);
ok(
	test &&
		ts.isIfStatement(test) &&
		ts.isThrowStatement(test.thenStatement) &&
		!test.elseStatement,
);
ok(
	write &&
		ts.isExpressionStatement(write) &&
		ts.isCallExpression(write.expression),
);
strictEqual(write.expression.expression.getText(), "models.set");
const [key, value] = write.expression.arguments;
ok(key && value && write.expression.arguments.length === 2);
strictEqual(value.getText(), "scope");
const lookup = fn.body.statements.find(ts.isFunctionDeclaration);
ok(lookup?.body);
strictEqual(lookup.name?.text, "binding");
strictEqual(lookup.parameters[0]?.getText(), "id");
const [get, missing, found] = lookup.body.statements;
strictEqual(lookup.body.statements.length, 3);
strictEqual(get?.getText(), "const scope = models.get(id);");
ok(
	missing &&
		ts.isIfStatement(missing) &&
		ts.isThrowStatement(missing.thenStatement) &&
		!missing.elseStatement,
);
strictEqual(missing.expression.getText(), "!scope");
strictEqual(found?.getText(), "return scope;");
const output = fn.body.statements.at(-1);
ok(
	output &&
		ts.isReturnStatement(output) &&
		output.expression &&
		ts.isObjectLiteralExpression(output.expression),
);
function projection(entry: ts.Expression, input: string) {
	ok(ts.isObjectLiteralExpression(entry) && entry.properties.length === 2);
	const [spread, tag] = entry.properties;
	ok(
		spread &&
			ts.isSpreadAssignment(spread) &&
			tag &&
			ts.isPropertyAssignment(tag),
	);
	strictEqual(spread.expression.getText(), input);
	strictEqual(tag.name.getText(), "scope");
	strictEqual(tag.initializer.getText(), `binding(${input}.plan)`);
}
const [spread, label, choice, ...maps] = output.expression.properties;
strictEqual(spread?.getText(), "...result");
strictEqual(label?.getText(), 'source: "developer-estimate"');
ok(
	choice &&
		ts.isPropertyAssignment(choice) &&
		choice.name.getText() === "choice",
);
projection(choice.initializer, "result.choice");
deepStrictEqual(
	maps.map((p) => p.name?.getText()),
	["comparisons", "frontier"],
);
for (const field of maps) {
	ok(ts.isPropertyAssignment(field) && ts.isCallExpression(field.initializer));
	strictEqual(
		field.initializer.expression.getText(),
		`result.${field.name.getText()}.map`,
	);
	const callback = field.initializer.arguments[0];
	ok(
		callback &&
			ts.isArrowFunction(callback) &&
			callback.parameters.length === 1 &&
			callback.parameters[0]?.getText() === "entry",
	);
	const body = callback.body;
	ok(ts.isParenthesizedExpression(body));
	projection(body.expression, "entry");
}
const code = `
(define-fun accept () Bool (not ${predicate(test.expression)}))
(define-fun next () Index (store prior ${operand(key)} candidate))
(check-sat)
(push)(assert (distinct accept (and (eligible candidate) (fresh candidate))))(check-sat)(pop)
(push)(assert (not (invariant empty key)))(check-sat)(pop)
(assert accept)
(assert (invariant prior key))
(check-sat)
(push)(assert (not (and (invariant next key)
 (= (select next (model candidate)) candidate)
 (=> (distinct key (model candidate)) (= (select next key) (select prior key))))))(check-sat)(pop)
(assert (and (eligible other) (fresh other) (distinct (model other) (model candidate))))
(check-sat)
(push)(assert (distinct (store next (model other) other)
 (store (store prior (model other) other) (model candidate) candidate)))(check-sat)(pop)
(push)(assert (distinct (select next (model candidate)) (select (store prior (model other) candidate) (model candidate))))(check-sat)(pop)`;
const results = execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:15"], {
	input: model + code,
	encoding: "utf8",
});
deepStrictEqual(results.trim().split(/\s+/), [
	"sat",
	"unsat",
	"unsat",
	"sat",
	"unsat",
	"sat",
	"unsat",
	"sat",
]);
console.log(
	"scope guard, model insertion, preservation and permutation obligations passed",
);
