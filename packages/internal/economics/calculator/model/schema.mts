import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { parse } from "./bind.mts";
import { type RecordConstraints, verifyBranches } from "./branches.mts";
import { identifierPattern, verifyWireLanguage } from "./language.mts";

export type Schema = {
	title?: string;
	const?: string;
	type?: string;
	properties?: Record<string, Schema>;
	required?: string[];
	allOf?: Schema[];
	additionalProperties?: boolean;
	unevaluatedProperties?: boolean;
	not?: { const: string };
	pattern?: string;
	$ref?: string;
	enum?: string[];
	items?: Schema;
	minItems?: number;
	prefixItems?: Schema[];
	minimum?: number;
	maximum?: number;
	exclusiveMinimum?: number;
	exclusiveMaximum?: number;
};
const bounds = new Map(
	Object.entries({
		minimum: ">=",
		maximum: "<=",
		exclusiveMinimum: ">",
		exclusiveMaximum: "<",
	}),
);
function emittedRange(schema: Schema): string[] {
	const result: string[] = [];
	for (const [field, value] of Object.entries(schema)) {
		if (field === "allOf") {
			ok(schema.allOf);
			for (const child of schema.allOf) result.push(...emittedRange(child));
		} else if (field === "type") {
			strictEqual(value, "integer");
			result.push("(is_int x)");
		} else {
			const op = bounds.get(field);
			ok(op && Number.isSafeInteger(value), field);
			result.push(`(${op} x ${value})`);
		}
	}
	return result;
}
function range(text: string, schema: Schema) {
	const [type, ...constraints] = text.split(" & ");
	ok(type === "int" || type === "uint32", text);
	const terms = ["(is_int x)"];
	if (type === "uint32") terms.push("(>= x 0)", "(<= x 4294967295)");
	for (const condition of constraints) {
		const match = /^(>=|<=|>|<)([0-9]+)$/.exec(condition);
		ok(match, text);
		terms.push(`(${match[1]} x ${match[2]})`);
	}
	const source = `(and ${terms.join(" ")})`;
	const target = `(and ${emittedRange(schema).join(" ")})`;
	return `(push)(assert ${source})(check-sat)(pop)
 (push)(assert (distinct ${source} ${target}))(check-sat)(pop)
 (push)(assert (distinct ${source} (not ${target})))(check-sat)(pop)`;
}
function scalar(type: string): Schema {
	if (type === "#Grant & {expires: uint32}")
		return {
			allOf: [
				scalar("#Grant"),
				{
					type: "object",
					required: ["expires"],
					properties: {
						expires: { type: "integer", minimum: 0, maximum: 4294967295 },
					},
				},
			],
			unevaluatedProperties: false,
		};
	if (type === "#MoveInt & >0")
		return {
			allOf: [scalar("#MoveInt"), { type: "number", exclusiveMinimum: 0 }],
		};
	if (type === '"review-previous-target"') return { const: JSON.parse(type) };
	if (type === "bool") return { type: "boolean" };
	if (type === 'string & !=""') return { type: "string", not: { const: "" } };
	if (type.startsWith("string & =~")) {
		const expression: string = JSON.parse(type.slice("string & =~".length));
		if (
			[
				"^[a-z0-9][a-z0-9_-]{0,62}$",
				"^[a-f0-9]{64}$",
				"^[a-f0-9]{128}$",
			].includes(expression)
		)
			return { type: "string", pattern: identifierPattern(expression) };
		ok(
			[
				"^[A-Z]{3}$",
				"^(0|[1-9][0-9]{0,39})$",
				"^(0|[1-9][0-9]{0,59})(\\.[0-9]{1,36})?$",
			].includes(expression),
			type,
		);
		const pattern = expression
			.replaceAll("(", "(?:(?:")
			.replaceAll(")", "))")
			.replaceAll("[0-9]", "(?:[0-9])")
			.replaceAll("[A-Z]", "(?:[A-Z])");
		verifyWireLanguage(expression, pattern);
		console.log(
			"CUE and generated wire patterns agree with length and character constraints",
			expression,
		);
		return { type: "string", pattern };
	}
	if (/^#\w+$/.test(type)) return { $ref: `#/$defs/${type.slice(1)}` };
	if (type.startsWith('"'))
		return { enum: type.split(" | ").map((v) => JSON.parse(v)) };
	const list = /^\[(#\w+, )?\.\.\.(#\w+)\]$/.exec(type);
	ok(list?.[2], type);
	const items = scalar(list[2]);
	if (list[1]) {
		strictEqual(list[1], `${list[2]}, `);
		return { type: "array", items, minItems: 1, prefixItems: [items] };
	}
	return { type: "array", items };
}
export function verifySchemas(
	root: URL,
	file: string,
	group: "data_models" | "approved_move" = "data_models",
) {
	const read = (path: string) => readFileSync(new URL(path, root), "utf8");
	const tree = parse(read(`${group}/validate.js`));
	const records = new Map<string, RecordConstraints>();
	const schemas = new Map<string, Schema>();
	for (const s of tree.statements)
		if (ts.isVariableStatement(s))
			for (const d of s.declarationList.declarations) {
				if (!/^schema\d+$/.test(d.name.getText())) continue;
				ok(d.initializer);
				const schema: Schema = JSON.parse(d.initializer.getText());
				if (schema.title) {
					const { title, ...body } = schema;
					if (body.properties) {
						const ranges = new Map<string, string>();
						for (const [field, value] of Object.entries(body.properties)) {
							if (
								value.type === "integer" ||
								(value.allOf && !value.allOf[0]?.$ref)
							)
								ranges.set(field, `(and ${emittedRange(value).join(" ")})`);
						}
						records.set(d.name.getText(), {
							title,
							fields: Object.keys(body.properties).sort(),
							required: body.required ?? [],
							ranges,
						});
					}
					ok(!schemas.has(title));
					schemas.set(title, body);
				}
			}
	const inventory = new Map(schemas);
	const definitions = read(`../../../data-models/${file}`).trim().split(/^#/m);
	strictEqual(definitions.shift()?.trim(), `package ${group}`);
	const proofs: string[] = [];
	let fields = 0;
	for (const definition of definitions) {
		const match = /^(\w+):\s*([\s\S]+)$/.exec(definition.trim());
		ok(match?.[1] && match[2]);
		const [, name, body] = match;
		const schema = schemas.get(name);
		ok(schema, name);
		schemas.delete(name);
		if (!body.startsWith("{")) {
			if (body.startsWith("int & ")) proofs.push(range(body, schema));
			else deepStrictEqual(schema, scalar(body));
			continue;
		}
		ok(body.endsWith("}") && schema.properties);
		const required: string[] = [],
			properties: Record<string, Schema> = {};
		for (const field of body
			.slice(1, -1)
			.trim()
			.split(/\n|, (?=\w+\??:)/)) {
			const pair = /^(\w+)(\??):\s*(.+)$/.exec(field.trim());
			ok(pair?.[1] && pair[3], field);
			const key = pair[1],
				type = pair[3];
			ok(!Object.hasOwn(properties, key));
			fields++;
			if (
				!pair[2] &&
				!type.startsWith("[...") &&
				type !== '"review-previous-target"'
			)
				required.push(key);
			if (/^(int|uint32)\b/.test(type)) {
				const actual = schema.properties[key];
				ok(actual, key);
				proofs.push(range(type, actual));
				properties[key] = actual;
			} else properties[key] = scalar(type);
		}
		const expected: Schema = {
			type: "object",
			additionalProperties: false,
			properties,
		};
		if (required.length) expected.required = required.sort();
		deepStrictEqual(schema, expected);
	}
	strictEqual(schemas.size, 0);
	verifyBranches(tree, records, inventory);
	ok(proofs.length);
	const output = execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:60"], {
		encoding: "utf8",
		input: ["(declare-const x Real)", ...proofs].join("\n"),
	});
	strictEqual(output.trim(), "sat\nunsat\nsat\n".repeat(proofs.length).trim());
	console.log(
		fields,
		"CUE fields matched embedded schemas,",
		proofs.length,
		"range equivalences proved",
	);
}
