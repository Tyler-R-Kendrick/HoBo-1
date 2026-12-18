import { ok, strictEqual, throws } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const modules = [
	"commercial",
	"journal",
	"journal-log",
	"rates",
	"interpreter",
	"decimal",
	"funding",
	"kernel",
	"risk",
	"measurement",
];
const globals = new Set(
	"undefined Infinity Map RangeError BigInt String Number Array Object Math".split(
		" ",
	),
);
const methods = new Set(
	"begin close eligible entries every execute finish flatMap from fromEntries get has indexOf map matches max padStart reduce slice some split startsWith test toString".split(
		" ",
	),
);
const selection = new Map(
	Object.entries({
		commercial: ["simulate", "execute", "independent"],
		funding: ["active", "accrue", "amounts", "formatted"],
		measurement: ["bounded", "quantize"],
	}),
);
function audit(name: string, source: string) {
	const selected = selection.get(name);
	const path = fileURLToPath(new URL(`../dist/${name}.js`, import.meta.url));
	const options = {
		allowJs: true,
		noResolve: true,
		noLib: true,
		target: ts.ScriptTarget.ES2022,
	};
	const host = ts.createCompilerHost(options);
	host.readFile = (file) => (file === path ? source : undefined);
	const program = ts.createProgram([path], options, host);
	const file = program.getSourceFile(path);
	ok(file);
	const checker = program.getTypeChecker();
	const declaration = (node: ts.Identifier) =>
		(ts.isShorthandPropertyAssignment(node.parent)
			? checker.getShorthandAssignmentValueSymbol(node.parent)
			: checker.getSymbolAtLocation(node)
		)?.declarations?.[0];
	const inside = (node: ts.Node, scope: ts.Node) =>
		node.pos >= scope.pos && node.end <= scope.end;
	function fresh(node: ts.Expression, scope: ts.Node) {
		if (ts.isNewExpression(node) && node.expression.getText() === "Map") return;
		if (
			ts.isCallExpression(node) &&
			ts.isPropertyAccessExpression(node.expression) &&
			["map", "slice"].includes(node.expression.name.text)
		)
			return;
		ok(ts.isIdentifier(node), node.getText());
		const def = declaration(node);
		ok(
			def &&
				inside(def, scope) &&
				ts.isVariableDeclaration(def) &&
				def.initializer,
			`shared collection ${node.getText()}`,
		);
		ok(
			ts.isVariableDeclarationList(def.parent) &&
				def.parent.flags & ts.NodeFlags.Const,
		);
		if (!ts.isArrayLiteralExpression(def.initializer))
			fresh(def.initializer, scope);
	}
	function walk(node: ts.Node, scope: ts.FunctionDeclaration) {
		if (ts.isIdentifier(node)) {
			const parent = node.parent;
			if (
				(ts.isPropertyAccessExpression(parent) ||
					ts.isPropertyAssignment(parent) ||
					ts.isMethodDeclaration(parent) ||
					ts.isBindingElement(parent)) &&
				(ts.isBindingElement(parent) ? parent.propertyName : parent.name) ===
					node
			)
				return;
			const def = declaration(node);
			if (!def) {
				if (
					name === "journal-log" &&
					ts.isPropertyAccessExpression(parent) &&
					parent.getText() === "Array.isArray"
				)
					return;
				ok(globals.has(node.text), `ambient input ${node.text}`);
				if (["Math", "Object", "Number", "Array"].includes(node.text))
					ok(
						(ts.isCallExpression(parent) &&
							parent.expression === node &&
							node.text === "Number") ||
							(ts.isPropertyAccessExpression(parent) &&
								[
									"Number.MAX_SAFE_INTEGER",
									"Math.max",
									"Object.fromEntries",
									"Array.from",
								].includes(parent.getText())),
						parent.getText(),
					);
			} else if (!inside(def, scope)) {
				if (ts.isFunctionDeclaration(def))
					ok(!selected || selected.includes(node.text), node.text);
				else if (ts.isImportSpecifier(def)) {
					const target = def.parent.parent.parent;
					ok(
						ts.isImportDeclaration(target) &&
							ts.isStringLiteral(target.moduleSpecifier),
					);
					const origin = target.moduleSpecifier.text.slice(2, -3);
					const symbol = def.propertyName?.text ?? def.name.text;
					if (symbol === "accrue")
						ok(
							ts.isCallExpression(parent) &&
								parent.expression === node &&
								node.text === "accrue",
						);
					if (symbol === "parseAmount")
						strictEqual(
							target.moduleSpecifier.text,
							"./_generated/cue/data_models/parse.js",
						);
					else
						ok(
							target.moduleSpecifier.text === `./${origin}.js` &&
								modules.includes(origin) &&
								(selection.get(origin)?.includes(symbol) ?? true),
							symbol,
						);
				} else
					ok(
						ts.isVariableDeclaration(def) &&
							[
								"COEFFICIENT_LIMIT",
								"DECIMAL_PATTERN",
								"DIVISION_SCALE",
								"DECIMAL_ZERO",
							].includes(node.text),
						node.text,
					);
			}
		}
		if (ts.isNewExpression(node))
			ok(["Map", "RangeError"].includes(node.expression.getText()));
		if (ts.isCallExpression(node)) {
			const fn = node.expression;
			if (ts.isPropertyAccessExpression(fn)) {
				const method = fn.name.text;
				if (name === "journal-log" && fn.getText() === "Array.isArray")
					ok(scope.name?.text === "journalEntries");
				else if (["push", "set", "sort", "pop"].includes(method)) {
					if (name === "funding" && scope.name?.text === "accrue")
						strictEqual(fn.expression.getText(), "assets");
					else fresh(fn.expression, scope);
				} else if (name === "journal-log" && method === "next") {
					ok(ts.isIdentifier(fn.expression));
					const def = declaration(fn.expression);
					ok(
						def &&
							ts.isVariableDeclaration(def) &&
							def.initializer &&
							ts.isCallExpression(def.initializer) &&
							def.initializer.expression.getText() === "orderedTree" &&
							inside(def, scope),
					);
				} else if (name === "journal-log" && method === "at")
					fresh(fn.expression, scope);
				else ok(methods.has(method), `unapproved method ${method}`);
			} else {
				ok(ts.isIdentifier(fn), fn.getText());
				const callee = declaration(fn);
				if (callee)
					ok(
						(ts.isVariableDeclaration(callee) &&
							callee.initializer &&
							ts.isArrowFunction(callee.initializer) &&
							inside(callee, scope)) ||
							ts.isImportSpecifier(callee) ||
							ts.isFunctionDeclaration(callee) ||
							(ts.isParameter(callee) &&
								(["pick", "repeat", "choose"].includes(fn.text) ||
									(name === "journal-log" &&
										fn.text === "order" &&
										scope.name?.text === "orderedTree"))),
						`indirect call ${fn.text}`,
					);
				else ok(["Number", "BigInt", "String"].includes(fn.text), fn.text);
				if (fn.text === "accrue") {
					const arg = node.arguments[0];
					ok(arg);
					fresh(arg, scope);
				}
			}
		}
		let target: ts.Expression | undefined;
		if (
			ts.isBinaryExpression(node) &&
			node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
			node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
		)
			target = node.left;
		if (
			ts.isPostfixUnaryExpression(node) ||
			(ts.isPrefixUnaryExpression(node) &&
				(node.operator === ts.SyntaxKind.PlusPlusToken ||
					node.operator === ts.SyntaxKind.MinusMinusToken))
		)
			target = node.operand;
		if (target) {
			if (
				ts.isPropertyAccessExpression(target) &&
				target.name.text === "length"
			)
				fresh(target.expression, scope);
			else {
				ok(ts.isIdentifier(target), `nonlocal write ${target.getText()}`);
				const def = declaration(target);
				ok(
					def && inside(def, scope) && ts.isVariableDeclaration(def),
					target.text,
				);
			}
		}
		ok(
			!ts.isDeleteExpression(node) &&
				!ts.isAwaitExpression(node) &&
				!ts.isTaggedTemplateExpression(node) &&
				node.kind !== ts.SyntaxKind.ThisKeyword,
		);
		ts.forEachChild(node, (child) => walk(child, scope));
	}
	const pending = new Set(selected);
	for (const stmt of file.statements) {
		if (!ts.isFunctionDeclaration(stmt) || !stmt.name) continue;
		if (selected && !pending.delete(stmt.name.text)) continue;
		walk(stmt, stmt);
	}
	strictEqual(pending.size, 0);
}
for (const name of modules) {
	const source = readFileSync(
		new URL(`../dist/${name}.js`, import.meta.url),
		"utf8",
	);
	audit(name, source);
	if (name === "commercial") {
		for (const [from, to] of [
			["const decisions = new Map();", "const decisions = paths;"],
			["const outcomes = [];", "const outcomes = request.scenarios;"],
			["const outcomes = [];", "const outcomes = []; request.limit++;"],
			["const outcomes = [];", "const outcomes = []; Date.now();"],
			["const outcomes = [];", "const outcomes = []; Math.random();"],
			[
				"const outcomes = [];",
				"const outcomes = []; const random=Math.random; random();",
			],
			[
				"const outcomes = [];",
				"const outcomes = []; const alias=request.scenarios; alias.sort();",
			],
			[
				"const outcomes = [];",
				"const outcomes = []; const method=paths.pop; method();",
			],
		] as const)
			throws(() => audit(name, source.replace(from, to)));
	}
}
console.log(
	"Commercial choice evaluation writes only local state and fresh collections",
);
