import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { parse } from "./bind.mts";
import type { Schema } from "./schema.mts";

function normalized(n: ts.Node) {
	const ids = new Map<string, string>();
	const counts = new Map<string, number>();
	function print(node: ts.Node): string {
		if (ts.isIdentifier(node)) {
			const prefix = /^(data|len|valid|_errs|i|validate)\d+$/.exec(
				node.text,
			)?.[1];
			if (prefix) {
				if (!ids.has(node.text)) {
					const next = counts.get(prefix) ?? 0;
					ids.set(node.text, prefix + next);
					counts.set(prefix, next + 1);
				}
				return ids.get(node.text) ?? "";
			}
		}
		if (
			ts.isObjectLiteralExpression(node) &&
			ts.isCallExpression(node.parent) &&
			/^validate\d+$/.test(node.parent.expression.getText())
		)
			return "{}";
		if (
			ts.isArrayLiteralExpression(node) &&
			ts.isBinaryExpression(node.parent) &&
			node.parent.left.getText().endsWith(".errors")
		)
			return "[]";
		const parts = node
			.getChildren()
			.filter((child) => !ts.isEmptyStatement(child));
		return parts.length ? parts.map(print).join(" ") : node.getText();
	}
	return print(n);
}
const fail = "validate900.errors=[];return false;";
function envelope(body: string) {
	return `{let vErrors=null;let errors=0;const evaluated0=validate900.evaluated;
if(evaluated0.dynamicProps){evaluated0.props=undefined;}
if(evaluated0.dynamicItems){evaluated0.items=undefined;}
${body}validate900.errors=vErrors;return errors===0;}`;
}
function leaf(regex: string | undefined) {
	return envelope(
		regex
			? `if(errors===0){if(typeof data==="string"){if(!${regex}.test(data)){${fail}}}else{${fail}}}`
			: `if(typeof data!=="string"){${fail}}const _errs1=errors;const _errs2=errors;
if(""!==data){const err0={};if(vErrors===null){vErrors=[err0];}else{vErrors.push(err0);}errors++;}
var valid0=_errs2===errors;if(valid0){${fail}}else{errors=_errs1;if(vErrors!==null){if(_errs1){vErrors.length=_errs1;}else{vErrors=null;}}}`,
	);
}
function envelopeRecord(
	fn: ts.FunctionDeclaration,
	fields: Map<string, ts.Statement>,
) {
	ok(fn.body && fn.name);
	let missing = "",
		extra = "";
	function visit(node: ts.Node) {
		if (ts.isIfStatement(node)) {
			const condition = node.expression.getText();
			if (condition.includes("missing0 = ")) missing = condition;
			if (condition.startsWith("!") && condition.includes("key0"))
				extra = condition;
		}
		ts.forEachChild(node, visit);
	}
	visit(fn.body);
	ok(extra && missing);
	let sequence = "";
	for (const [key, block] of [...fields].reverse()) {
		sequence = `if(data.${key}!==undefined)${block.getText()}else{var valid0=true;}${sequence ? `if(valid0){${sequence}}` : ""}`;
	}
	const source =
		envelope(`if(errors===0){if(data&&typeof data=="object"&&!Array.isArray(data)){
 let missing0;if(${missing}){${fail}}else{const _errs1=errors;for(const key0 in data){
 if(${extra}){${fail}break;}}if(_errs1===errors){${sequence}}}
 }else{${fail}}}`);
	check(fn.body, source.replaceAll("validate900", fn.name.text));
}
function invoke(value: string) {
	return `if(!(validate901(${value},{}))) {vErrors=vErrors===null?validate901.errors:vErrors.concat(validate901.errors); errors=vErrors.length;}`;
}
function positiveAge(key: string) {
	return `{let data0=data.${key};
const _errs0=errors;const _errs1=errors;
${invoke("data0")}
var valid1=_errs1===errors;
if(valid1){const _errs2=errors;
if(errors===_errs2){if((typeof data0=="number")&&(isFinite(data0))){
if(data0<=0||isNaN(data0)){${fail}}
}else{${fail}}}
var valid1=_errs2===errors;}
var valid0=_errs0===errors;}`;
}
function integerLeaf() {
	return envelope(`if(!(((typeof data=="number")&&(!(data%1)&&!isNaN(data)))&&(isFinite(data)))){${fail}}
 if(errors===0){if((typeof data=="number")&&(isFinite(data))){
 if(data>9007199254740991||isNaN(data)){${fail}}else{if(data<0||isNaN(data)){${fail}}}
 }}`);
}
function requiredExpiry(key: string) {
	return `{
 let data0=data.${key};
 const _errs0=errors;
 const _errs1=errors;
 ${invoke("data0")}
 var valid1=_errs1===errors;
 if(valid1){
 const _errs2=errors;
 if(errors===_errs2){
 if(data0&&typeof data0=="object"&&!Array.isArray(data0)){
 let missing1;
 if((data0.expires===undefined)&&(missing1="expires")){${fail}}
 else{if(data0.expires!==undefined){
 let data1=data0.expires;
 const _errs3=errors;
 if(!(((typeof data1=="number")&&(!(data1%1)&&!isNaN(data1)))&&(isFinite(data1)))){${fail}}
 if(errors===_errs3){if((typeof data1=="number")&&(isFinite(data1))){
 if(data1>4294967295||isNaN(data1)){${fail}}else{if(data1<0||isNaN(data1)){${fail}}}
 }}
 }}
 }else{${fail}}
 }
 var valid1=_errs2===errors;
 }
 var valid0=_errs0===errors;
}`;
}
function list(field: string, head: boolean) {
	const loop = `for(let i0=${head ? 1 : 0};i0<len1;i0++){
 const _errs3=errors;${invoke("data0[i0]")}
 var valid2=_errs3===errors;if(!valid2){break;}
 }`;
	const body = head
		? `if(data0.length<1){${fail}}else{
 const len0=data0.length;
 if(len0>0){const _errs1=errors;${invoke("data0[0]")} var valid1=_errs1===errors;}
 if(valid1){const len1=data0.length;var valid2=len1<=1;if(!valid2){${loop}}}
 }`
		: `var valid2=true;const len1=data0.length;${loop}`;
	return `{let data0=data.${field};const _errs0=errors;
 if(errors===_errs0){if(Array.isArray(data0)){${body}}else{${fail}}}
 var valid0=_errs0===errors;}`;
}
function check(block: ts.Statement, source: string) {
	const expected = parse(source).statements[0];
	ok(expected);
	const left = normalized(expected),
		right = normalized(block);
	strictEqual(right, left);
}
function target(block: ts.Node) {
	const calls = new Set<string>();
	function walk(n: ts.Node) {
		if (ts.isCallExpression(n) && /^validate\d+$/.test(n.expression.getText()))
			calls.add(n.expression.getText());
		ts.forEachChild(n, walk);
	}
	walk(block);
	strictEqual(calls.size, 1);
	const [callee] = calls;
	ok(callee);
	return callee;
}
export function structure(tree: ts.SourceFile, schemas: Map<string, Schema>) {
	const references = new Map<string, string>();
	const edges: { to: string; expected: string }[] = [];
	const patterns = new Map<string, string>();
	for (const s of tree.statements)
		if (ts.isVariableStatement(s)) {
			for (const d of s.declarationList.declarations) {
				if (s.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
					const to = d.initializer?.getText();
					ok(to);
					edges.push({ to, expected: d.name.getText() });
				}
				if (d.initializer && ts.isNewExpression(d.initializer)) {
					strictEqual(d.initializer.expression.getText(), "RegExp");
					strictEqual(d.initializer.arguments?.length, 2);
					ok(!patterns.has(d.name.getText()));
					const [expression, flags] = d.initializer.arguments ?? [];
					ok(
						expression &&
							ts.isStringLiteral(expression) &&
							flags?.getText() === '"u"',
					);
					patterns.set(d.name.getText(), expression.text);
				}
			}
		}
	const aliases = new Map<string, string>();
	for (const f of tree.statements) {
		if (!ts.isFunctionDeclaration(f) || !f.body || !f.name) continue;
		const name = f.name.text;
		const text = f.body.getText();
		if (text.includes("key0")) continue;
		if (text.includes("vErrors.concat(")) {
			check(f.body, envelope(invoke("data")));
			aliases.set(name, target(f.body));
			continue;
		}
		if (text.includes("data % 1")) {
			const integer = schemas.get("MoveInt");
			ok(
				integer?.type === "integer" &&
					integer.maximum === Number.MAX_SAFE_INTEGER &&
					integer.minimum === 0,
			);
			check(f.body, integerLeaf());
			references.set(name, "MoveInt");
			continue;
		}
		const regex = /!(pattern\d+)\.test\(data\)/.exec(text)?.[1];
		const match = [...schemas].filter(
			([, s]) =>
				s.type === "string" &&
				(regex
					? s.pattern === patterns.get(regex)
					: s.not?.const === "" && text.includes('"" !== data')),
		);
		strictEqual(match.length, 1);
		const found = match[0];
		ok(found);
		check(f.body, leaf(regex));
		references.set(name, found[0]);
	}
	function record(
		fn: ts.FunctionDeclaration,
		title: string,
		fields: Map<string, ts.Statement>,
	) {
		ok(fn.name);
		envelopeRecord(fn, fields);
		references.set(fn.name.text, title);
		const schema = schemas.get(title);
		ok(schema?.properties);
		for (const [key, block] of fields) {
			const value: Schema | undefined = schema.properties[key];
			ok(value);
			const ref = value.$ref ?? value.items?.$ref ?? value.allOf?.[0]?.$ref;
			if (ref) {
				if (value.allOf && ref === "#/$defs/MoveInt")
					check(block, positiveAge(key));
				else if (value.allOf) check(block, requiredExpiry(key));
				else if (value.items) check(block, list(key, value.minItems === 1));
				else
					check(
						block,
						`{const _errs0=errors;${invoke(`data.${key}`)}var valid0=_errs0===errors;}`,
					);
				edges.push({
					to: target(block),
					expected: ref.slice("#/$defs/".length),
				});
			} else if (value.type === "boolean")
				check(
					block,
					`{const _errs0=errors;if(typeof data.${key}!=="boolean"){${fail}}var valid0=_errs0===errors;}`,
				);
			else if (value.const !== undefined)
				check(
					block,
					`{const _errs0=errors;if(${JSON.stringify(value.const)}!==data.${key}){${fail}}var valid0=_errs0===errors;}`,
				);
			else if (value.enum) {
				const condition = value.enum
					.map((x) => `(data0 === ${JSON.stringify(x)})`)
					.reduce((a, b) => `(${a} || ${b})`);
				check(
					block,
					`{let data0=data.${key};const _errs0=errors;if(!${condition}){${fail}}var valid0=_errs0===errors;}`,
				);
			} else if (value.pattern) {
				const pattern = /!(pattern\d+)\.test/.exec(block.getText())?.[1];
				ok(pattern);
				strictEqual(patterns.get(pattern), value.pattern);
				check(
					block,
					`{let data0=data.${key};const _errs0=errors;if(errors===_errs0){if(typeof data0==="string"){if(!${pattern}.test(data0)){${fail}}}else{${fail}}}var valid0=_errs0===errors;}`,
				);
			} else ok(value.type === "integer" || value.allOf, key);
		}
	}
	function finish() {
		const proof = readFileSync(
			new URL("Validation.smt2", import.meta.url),
			"utf8",
		);
		const run = (input: string) =>
			execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
				input,
				encoding: "utf8",
			}).trim();
		strictEqual(run(proof), "sat\nunsat");
		for (const [before, after] of [
			["(+ errors childErrors)", "errors"],
			["(and prefix present)", "prefix"],
			["(+ index 1)", "index"],
			["(ite nonempty 1 0)", "0"],
		] as const)
			strictEqual(run(proof.replace(before, after)), "sat\nsat", before);
		for (const { to, expected } of edges)
			strictEqual(references.get(aliases.get(to) ?? to), expected, to);
		console.log(
			edges.length,
			"validator references and collection traversals bound",
		);
	}
	return { record, finish };
}
