import { ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { bind, parse } from "./bind.mts";

function effects(text: string) {
	const file = parse(text);
	const functions = new Set<string>();
	for (const s of file.statements)
		if (ts.isFunctionDeclaration(s)) {
			ok(
				s.name &&
					/^validate\d+$/.test(s.name.text) &&
					!functions.has(s.name.text),
			);
			functions.add(s.name.text);
		}
	ok(functions.size > 0);
	function privateWrite(target: string, expression: ts.Expression) {
		const rhs = expression.getText();
		if (target === "vErrors") {
			ok(
				/^(null|\[err\d+\]|vErrors === null \? validate(\d+)\.errors : vErrors\.concat\(validate\2\.errors\))$/.test(
					rhs,
				),
				rhs,
			);
			if (ts.isConditionalExpression(expression)) {
				const guard = ts.findAncestor(expression, ts.isIfStatement);
				ok(guard);
				const child = /^!\((validate\d+)\(/.exec(
					guard.expression.getText(),
				)?.[1];
				ok(child && functions.has(child));
				strictEqual(expression.whenTrue.getText(), `${child}.errors`);
			}
		} else if (/^validate\d+\.errors$/.test(target)) {
			const owner = ts.findAncestor(expression, ts.isFunctionDeclaration);
			ok(owner?.name);
			strictEqual(target, `${owner.name.text}.errors`);
			if (rhs !== "vErrors") {
				ok(ts.isArrayLiteralExpression(expression));
				strictEqual(expression.elements.length, 1);
				const diagnostic = expression.elements[0];
				ok(diagnostic && ts.isObjectLiteralExpression(diagnostic));
			}
		} else if (/^validate\d+\.evaluated$/.test(target))
			ok(ts.isObjectLiteralExpression(expression));
		else
			ok(
				/^(errors|missing\d+|evaluated\d+\.(props|items)|vErrors\.length)$/.test(
					target,
				),
				target,
			);
	}
	function walk(n: ts.Node) {
		if (ts.isFunctionLike(n)) {
			ok(ts.isFunctionDeclaration(n) && ts.isSourceFile(n.parent));
			strictEqual(
				n.parameters.map((p) => p.getText()).join(","),
				'data,{ instancePath = "", parentData, parentDataProperty, rootData = data, dynamicAnchors = {} } = {}',
			);
		}
		if (ts.isVariableDeclaration(n)) {
			const id = n.name.getText(),
				init = n.initializer?.getText();
			ok(ts.isIdentifier(n.name) && !functions.has(id));
			if (id === "vErrors") strictEqual(init, "null");
			if (/^evaluated\d+$/.test(id))
				ok(init && /^validate\d+\.evaluated$/.test(init));
			if (/^func\d+$/.test(id))
				strictEqual(init, "Object.prototype.hasOwnProperty");
			if (/^pattern\d+$/.test(id))
				ok(n.initializer && ts.isNewExpression(n.initializer));
		}
		if (ts.isCallExpression(n)) {
			const callee = n.expression.getText();
			ok(
				functions.has(callee) ||
					/^(pattern\d+\.test|func\d+\.call|Array\.isArray|isFinite|isNaN|vErrors\.(push|concat))$/.test(
						callee,
					),
				callee,
			);
		}
		if (ts.isNewExpression(n)) strictEqual(n.expression.getText(), "RegExp");
		if (
			ts.isBinaryExpression(n) &&
			n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
			n.operatorToken.kind <= ts.SyntaxKind.LastAssignment
		) {
			strictEqual(n.operatorToken.kind, ts.SyntaxKind.EqualsToken);
			privateWrite(n.left.getText(), n.right);
		}
		if (ts.isPostfixUnaryExpression(n) || ts.isPrefixUnaryExpression(n)) {
			if (
				n.operator === ts.SyntaxKind.PlusPlusToken ||
				n.operator === ts.SyntaxKind.MinusMinusToken
			)
				ok(/^(errors|i\d+)$/.test(n.operand.getText()));
		}
		ok(
			!ts.isDeleteExpression(n) &&
				!ts.isTaggedTemplateExpression(n) &&
				!ts.isWithStatement(n) &&
				!ts.isClassDeclaration(n) &&
				!ts.isClassExpression(n),
		);
		if (ts.isForInStatement(n) || ts.isForOfStatement(n))
			ok(ts.isVariableDeclarationList(n.initializer));
		ts.forEachChild(n, walk);
	}
	walk(file);
	const names: string[] = [];
	for (const s of file.statements)
		if (
			ts.isVariableStatement(s) &&
			s.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
		) {
			for (const d of s.declarationList.declarations) {
				ok(d.initializer && functions.has(d.initializer.getText()));
				names.push(d.name.getText());
			}
		}
	return names;
}
export function verifyParser(
	root: URL,
	required: string[],
	group: "data_models" | "approved_move" = "data_models",
) {
	const inputs = new Set<string>();
	const read = (path: string) => {
		const url = new URL(path, root);
		if (path.endsWith(".js")) inputs.add(url.href);
		return readFileSync(url, "utf8");
	};
	const validators = read(`${group}/validate.js`);
	const names = effects(validators);
	const coverage: {
		total: number;
		supported: number;
		definitions: { name: string; supported: boolean; file: string }[];
	} = JSON.parse(read("../../../src/_generated/cue/coverage.json"));
	strictEqual(coverage.total, coverage.definitions.length);
	strictEqual(
		coverage.supported,
		coverage.definitions.filter((d) => d.supported).length,
	);
	const definitions =
		group === "data_models"
			? coverage.definitions
			: coverage.definitions.filter((d) => d.file === `${group}.cue`);
	strictEqual(definitions.length, names.length);
	const declared = new Set(definitions.map((d) => d.name));
	strictEqual(declared.size, names.length);
	for (const entry of definitions) ok(entry.supported);
	for (const name of names) ok(declared.delete(name), name);
	for (const name of required) ok(names.includes(name), name);
	throws(
		() =>
			effects(
				`${validators}\nfunction validate999999(data, { instancePath = "", parentData, parentDataProperty, rootData = data, dynamicAnchors = {} } = {}){data.cost=0;}`,
			),
		/data.cost/,
	);
	const failure = /(validate\d+)\.errors = \[\{[^\n]*\}\];/.exec(validators);
	ok(failure?.[1]);
	for (const replacement of [
		`${failure[1]}.errors = [];`,
		failure[0].replace(failure[1], "validate999999"),
	])
		throws(() => effects(validators.replace(failure[0], replacement)));
	const readFailure =
		/vErrors === null \? (validate\d+)\.errors : vErrors\.concat\(\1\.errors\)/.exec(
			validators,
		);
	const childName = readFailure?.[1];
	ok(childName);
	throws(() =>
		effects(
			validators.replace(
				readFailure[0],
				readFailure[0].replaceAll(childName, "validate999999"),
			),
		),
	);
	const wrappers = names
		.map(
			(name) => `const ${name}Parser=cueParser("${name}",validate${name});
 export function parse${name}(value){return ${name}Parser.parse(value);}
 export function check${name}(value){return ${name}Parser.check(value);}`,
		)
		.join("\n");
	const imports = names.map((name) => `${name} as validate${name}`).join(",");
	const grammar = parse(
		`import {cueParser} from "${group === "data_models" ? "../cue.js" : "@hobo/core/cue"}";import {${imports}} from "./validate.js";${wrappers}`,
	);
	bind(grammar, parse(read(`${group}/parse.js`)), new Map());
	if (group === "data_models") verifyRuntime(read("cue.js"));
	else {
		const core = JSON.parse(
			read("../../../node_modules/@hobo/core/package.json"),
		);
		strictEqual(core.exports["./cue"].default, "./dist/cue.js");
		verifyRuntime(read("../../../node_modules/@hobo/core/dist/cue.js"));
	}
	console.log(
		names.length,
		"generated parser bindings and validator write sets checked",
	);
	return inputs;
}

function verifyRuntime(code: string) {
	const holes = new Map<string, ts.Node>();
	bind(
		parse(`export class CueConstraintError extends TypeError {
    definition;
    violations;
    constructor(definition, violations) {
        super(\`#\${definition}: \${violations
            .map((violation) => \`\${violation.path || "/"} \${violation.message}\`)
            .join("; ")}\`);
        this.name = "CueConstraintError";
        this.definition = definition;
        this.violations = violations;
    }
}
const LONE_SURROGATE = $unicode;
function pointer(path, segment) {
    return \`\${path}/\${String(segment).replaceAll("~", "~0").replaceAll("/", "~1")}\`;
}
function jsonViolation(value, path) {
    if ($unit)
        return undefined;
    if ($string) {
        return $text
            ? { path, keyword: "utf8", message: "must be valid Unicode text" }
            : undefined;
    }
    if ($number) {
        return $finite
            ? undefined
            : { path, keyword: "number", message: "must be a finite number" };
    }
    if ($array) {
        for (let index = 0; index < value.length; index += 1) {
            if ($hole)
                return {
                    path: pointer(path, index),
                    keyword: "json",
                    message: "must not be a hole",
                };
            const found = jsonViolation(value[index], pointer(path, index));
            if ($arrayChild)
                return found;
        }
        return undefined;
    }
    if ($object) {
        const prototype = Object.getPrototypeOf(value);
        if ($prototype)
            return { path, keyword: "json", message: "must be a plain object" };
        for (const [key, entry] of Object.entries(value)) {
            const at = pointer(path, key);
            if ($key)
                return {
                    path: at,
                    keyword: "utf8",
                    message: "field name must be valid Unicode text",
                };
            const found = jsonViolation(entry, at);
            if ($recordChild)
                return found;
        }
        return undefined;
    }
    return { path, keyword: "json", message: \`must not be \${typeof value}\` };
}
function deepFreeze(value) {
    if ($freeze) {
        for (const entry of Object.values(value))
            deepFreeze(entry);
        Object.freeze(value);
    }
    return value;
}
export function cueParser(definition, validate) {
    const check = (value) => {
        const unrepresentable = jsonViolation(value, "");
        if ($invalid)
            return { ok: false, violations: [unrepresentable] };
        const copy = structuredClone(value);
        if ($accepted)
            return { ok: true, value: deepFreeze(copy) };
        return {
            ok: false,
            violations: (validate.errors ?? []).map((error) => ({
                path: error.instancePath ?? "",
                keyword: error.keyword ?? "constraint",
                message: error.message ?? "violates the constraint",
            })),
        };
    };
    return Object.freeze({
        definition,
        check,
        parse(value) {
            const result = check(value);
            if ($success)
                return result.value;
            throw new CueConstraintError(definition, result.violations);
        },
    });
}
`),
		parse(code),
		holes,
	);
	const pattern = holes.get("$unicode");
	ok(pattern && ts.isRegularExpressionLiteral(pattern));
	holes.delete("$unicode");
	const match =
		/^\/\[\\u([\dA-F]{4})-\\u([\dA-F]{4})\]\(\?!\[\\u([\dA-F]{4})-\\u([\dA-F]{4})\]\)\|\(\?<!\[\\u([\dA-F]{4})-\\u([\dA-F]{4})\]\)\[\\u([\dA-F]{4})-\\u([\dA-F]{4})\]\/$/.exec(
			pattern.getText(),
		);
	ok(match);
	const intervals = match.slice(1).map((v) => Number.parseInt(v, 16));
	const ranges = ["high", "following", "preceding", "low"].map(
		(name, i) =>
			`(define-fun ${name} ((x Int)) Bool (and (<= ${intervals[i * 2]} x) (<= x ${intervals[i * 2 + 1]})))`,
	);
	const jsonGuards = new Map<string, string>();
	for (const [id, expected, term] of [
		[
			"unit",
			'value === null || typeof value === "boolean"',
			"(or (= kind 0) (= kind 1))",
		],
		["string", 'typeof value === "string"', "(= kind 2)"],
		["text", "LONE_SURROGATE.test(value)", "invalidText"],
		["number", 'typeof value === "number"', "(= kind 3)"],
		["finite", "Number.isFinite(value)", "finite"],
		["array", "Array.isArray(value)", "array"],
		["hole", "!(index in value)", "(not present)"],
		["object", 'typeof value === "object"', "(or (= kind 0) (<= 4 kind 5))"],
		[
			"prototype",
			"prototype !== Object.prototype && prototype !== null",
			"(and (not plain) (not nullPrototype))",
		],
		["key", "LONE_SURROGATE.test(key)", "invalidKey"],
		[
			"freeze",
			'value !== null && typeof value === "object" && !Object.isFrozen(value)',
			"(and (distinct kind 0) (or (= kind 0) (<= 4 kind 5)) (not frozen))",
		],
		["arrayChild", "found", "childBad"],
		["recordChild", "found", "childBad"],
	] as const) {
		const key = `$${id}`;
		const expr = holes.get(key);
		ok(expr, id);
		strictEqual(expr.getText(), expected);
		holes.delete(key);
		jsonGuards.set(id, term);
	}
	const tree = readFileSync(new URL("JsonTree.smt2", import.meta.url), "utf8");
	function translateTree(mutation?: string) {
		return tree.replace(/@(\w+)/g, (_, id: string) => {
			const term = jsonGuards.get(id);
			ok(term, id);
			return mutation === id ? `(not ${term})` : term;
		});
	}
	const predicates = new Map([
		["unrepresentable", "invalid"],
		["validate(copy)", "valid"],
		["result.ok", "ok"],
	]);
	const substitutions = [...holes].map(([name, node]) => {
		const term = predicates.get(node.getText());
		ok(term, node.getText());
		return `(define-fun impl_${name.slice(1)} () Bool ${term})`;
	});
	const source = readFileSync(new URL("Parser.smt2", import.meta.url), "utf8");
	const proof = source.replace("; predicates", substitutions.join("\n"));
	const run = (input: string) =>
		execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
			encoding: "utf8",
			input,
		}).trim();
	const diagnostics = readFileSync(
		new URL("ValidatorErrors.smt2", import.meta.url),
		"utf8",
	);
	strictEqual(run(diagnostics), "unsat\nsat\nsat");
	for (const [from, to] of [
		["(result false false 1)", "(result false false 0)"],
		["(+ errors childErrors)", "errors"],
		["(not agreed)", "agreed"],
		["(and (success count) present)", "present"],
		["(and (success count) present)", "(success count)"],
		["(result prior (success count) count)", "(result prior true count)"],
	] as const)
		strictEqual(run(diagnostics.replace(from, to)).split("\n")[0], "sat", from);
	console.log(
		"Every failed child validator propagates one error through arbitrary enclosing records and lists",
	);
	const unicode = readFileSync(
		new URL("Unicode.smt2", import.meta.url),
		"utf8",
	).replace("; ranges", ranges.join("\n"));
	strictEqual(run(unicode), "unsat\nsat\nunsat\nsat\nsat\nsat");
	for (const range of ranges)
		strictEqual(
			run(
				unicode.replace(range, range.replace(/Bool .*/, "Bool false)")),
			).split("\n")[2],
			"sat",
			range,
		);
	strictEqual(
		run(translateTree()),
		"sat\nunsat\nsat\nsat\nsat\nunsat\nsat\nsat",
	);
	for (const [from, to] of [
		["(store done entry true)", "done"],
		["(store done root true)", "done"],
		["(store done root true)", "(store fresh root true)"],
		[
			"(prefix done width)\n  (and (closed published)",
			"(prefix done cursor)\n  (and (closed published)",
		],
		["(select entries cursor)", "(select entries (+ cursor 1))"],
		["(Array Int Bool)) false", "(Array Int Bool)) true"],
	] as const) {
		const program = translateTree();
		ok(program.includes(from), from);
		strictEqual(run(program.replace(from, to)).split("\n")[5], "sat", from);
	}
	const forest = readFileSync(
		new URL("JsonForest.smt2", import.meta.url),
		"utf8",
	).replace(/@(\w+)/g, (_, id: string) => {
		const term = jsonGuards.get(id);
		ok(term, id);
		return term;
	});
	strictEqual(run(forest), "unsat\nsat\nsat");
	for (const [from, to] of [
		["(>= prior 0) prior", "false prior"],
		["(+ width actual)", "actual"],
		["(+ prior 1)", "prior"],
		["(ite array (not present) invalidKey)", "invalidKey"],
		["(ite array childBad childBad)", "(and array childBad)"],
		["(not nullPrototype)", "nullPrototype"],
		["(not finite)", "finite"],
	] as const)
		strictEqual(run(forest.replace(from, to)).split("\n")[0], "sat", from);
	console.log(
		"First JSON rejection agrees with preorder specification over all finite mixed records and arrays",
	);
	const freezeGuard = jsonGuards.get("freeze");
	ok(freezeGuard);
	const closedRoot = "(=> (select state root) (prefix state width))";
	ok(tree.includes(closedRoot));
	const closure = closedRoot
		.replace("(select state root)", "(and container frozen)")
		.replace("(prefix state width)", "childrenFrozen");
	const freeze = readFileSync(new URL("Freeze.smt2", import.meta.url), "utf8")
		.replace("@freeze", freezeGuard)
		.replace("@closure", closure);
	strictEqual(run(freeze), "unsat\nsat\nsat\nsat");
	for (const [from, to] of [
		[freezeGuard, "false"],
		["width false (= width 0)", "width true (= width 0)"],
		["width 0 true", "width 0 false"],
		["(+ cursor 1)", "(+ cursor 2)"],
		[
			"(returned k height width true deep)",
			"(returned k height width false deep)",
		],
		[
			"(visit k height width frozen deep)))",
			"(visit k height width frozen false)))",
		],
		["(or (not (container child)) sealed)", "sealed"],
	] as const)
		strictEqual(run(freeze.replace(from, to)).split("\n")[0], "sat", from);
	console.log(
		"Every frozen container encountered on a cloned JSON graph has recursively frozen children",
	);
	for (const name of jsonGuards.keys())
		strictEqual(run(translateTree(name)).split("\n")[1], "sat", name);
	console.log(
		"JSON node dispatch, first invalid child and structural descent proved",
	);
	strictEqual(run(proof), "sat\nunsat");
	for (const rule of substitutions)
		strictEqual(
			run(proof.replace(rule, rule.replace(/Bool \w+\)$/, "Bool false)"))),
			"sat\nsat",
		);
}
