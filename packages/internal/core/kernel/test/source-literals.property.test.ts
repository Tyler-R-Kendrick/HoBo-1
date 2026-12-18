import { spawnSync } from "node:child_process";
import { policyToJson } from "@cedar-policy/cedar-wasm/nodejs";
import fc from "fast-check";
import ts from "typescript";
import { describe, expect, expectTypeOf, it } from "vitest";
import { parseDocument } from "yaml";
import {
	CEDAR_RESERVED_WORDS,
	cedarEntityUid,
	quoteCedarIdent,
	quoteCedarString,
	quoteShellString,
	quoteShellVariable,
	quoteTypeScriptCommentLine,
	quoteTypeScriptIdent,
	quoteTypeScriptPropertyName,
	quoteTypeScriptString,
	quoteYamlString,
	type SafeIdent,
	type SafeLiteral,
	TYPESCRIPT_GLOBALS,
	TYPESCRIPT_RESERVED_WORDS,
	UnsafeSourceNameError,
} from "../src/source-literals.ts";

const HOSTILE = [
	"",
	'"',
	"'",
	"`",
	"\\",
	"\n",
	"\r\n",
	"\u2028",
	"\u0085",
	"\u0000",
	"\ud800",
	"\ufeff",
	"\u{e0020}",
	"\u{1d173}",
	"\u{10ffff}",
	"\u{1f600}",
	"*/",
	"/*",
	"${",
	"$(",
	"}",
	"#",
	": ",
	"- ",
	"::",
	"\\u{69}",
	"__proto__",
	...TYPESCRIPT_RESERVED_WORDS,
	...TYPESCRIPT_GLOBALS,
	...CEDAR_RESERVED_WORDS,
];

const hostileText = fc
	.array(
		fc.oneof(
			fc.constantFrom(...HOSTILE),
			fc.string({ unit: "binary", maxLength: 6 }),
			fc.stringMatching(/^[A-Za-z_$][A-Za-z0-9_$]{0,8}$/u),
		),
		{ maxLength: 4 },
	)
	.map((parts) => parts.join(""));

const RUNS = { numRuns: 400 };

function attempt<T>(quote: () => T): T | UnsafeSourceNameError {
	try {
		return quote();
	} catch (error) {
		if (error instanceof UnsafeSourceNameError) return error;
		throw error;
	}
}

function typeScriptIdentifiers(source: ts.SourceFile): string[] {
	const names: string[] = [];
	const visit = (node: ts.Node): void => {
		if (ts.isIdentifier(node)) names.push(node.text);
		ts.forEachChild(node, visit);
	};
	visit(source);
	return names;
}

describe("TypeScript fragments", () => {
	it("parse as the template with only the expected names", () => {
		fc.assert(
			fc.property(
				hostileText,
				hostileText,
				hostileText,
				hostileText,
				(typeName, propertyName, value, comment) => {
					const ident = attempt(() => quoteTypeScriptIdent(typeName));
					if (ident instanceof UnsafeSourceNameError) {
						expect(
							/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(typeName) &&
								!TYPESCRIPT_RESERVED_WORDS.has(typeName) &&
								!TYPESCRIPT_GLOBALS.has(typeName),
						).toBe(false);
						return;
					}
					const text = [
						`/** ${quoteTypeScriptCommentLine(comment)} */`,
						`export interface ${ident} { readonly ${quoteTypeScriptPropertyName(propertyName)}: string }`,
						`export const value = ${quoteTypeScriptString(value)};`,
					].join("\n");
					const source = ts.createSourceFile(
						"generated.ts",
						text,
						ts.ScriptTarget.Latest,
						true,
						ts.ScriptKind.TS,
					);
					const diagnostics = (
						source as ts.SourceFile & {
							parseDiagnostics: readonly ts.Diagnostic[];
						}
					).parseDiagnostics;
					expect(diagnostics).toEqual([]);
					expect(source.statements).toHaveLength(2);
					const [declaration, constant] = source.statements;
					if (
						declaration === undefined ||
						!ts.isInterfaceDeclaration(declaration) ||
						constant === undefined ||
						!ts.isVariableStatement(constant)
					)
						throw new Error(`unexpected shape:\n${text}`);
					expect(declaration.name.text).toBe(typeName);
					const [member] = declaration.members;
					expect(declaration.members).toHaveLength(1);
					const memberName = member?.name;
					expect(
						memberName !== undefined &&
							(ts.isIdentifier(memberName) || ts.isStringLiteral(memberName))
							? memberName.text
							: undefined,
					).toBe(propertyName);
					const initializer =
						constant.declarationList.declarations[0]?.initializer;
					expect(
						initializer !== undefined && ts.isStringLiteral(initializer)
							? initializer.text
							: undefined,
					).toBe(value);
					const expected = [typeName, "value"];
					if (
						/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(propertyName) &&
						propertyName !== "__proto__"
					)
						expected.splice(1, 0, propertyName);
					expect(typeScriptIdentifiers(source)).toEqual(expected);
				},
			),
			RUNS,
		);
	});

	it("refuses every reserved word and global as a binding name", () => {
		for (const name of [...TYPESCRIPT_RESERVED_WORDS, ...TYPESCRIPT_GLOBALS])
			expect(() => quoteTypeScriptIdent(name)).toThrow(UnsafeSourceNameError);
		expect(() =>
			quoteTypeScriptIdent("Bindings", new Set(["Bindings"])),
		).toThrow(UnsafeSourceNameError);
	});
});

describe("Cedar fragments", () => {
	it("parse as the template with only the expected entities", () => {
		fc.assert(
			fc.property(
				fc.array(hostileText, { minLength: 1, maxLength: 2 }),
				hostileText,
				hostileText,
				hostileText,
				hostileText,
				(typePath, id, action, attribute, value) => {
					const principal = attempt(() =>
						cedarEntityUid(typePath.join("::"), id),
					);
					const key = attempt(() => quoteCedarIdent(attribute));
					const action_ = attempt(() => quoteCedarString(action));
					const value_ = attempt(() => quoteCedarString(value));
					if (
						principal instanceof UnsafeSourceNameError ||
						key instanceof UnsafeSourceNameError ||
						action_ instanceof UnsafeSourceNameError ||
						value_ instanceof UnsafeSourceNameError
					)
						return;
					const text = `permit(principal == ${principal}, action == Action::${action_}, resource) when { context.${key} == ${value_} };`;
					const answer = policyToJson(text);
					if (answer.type !== "success")
						throw new Error(`${text}\n${JSON.stringify(answer.errors)}`);
					expect(answer.json).toMatchObject({
						principal: { entity: { type: typePath.join("::"), id } },
						action: { entity: { type: "Action", id: action } },
						conditions: [
							{
								body: {
									"==": {
										left: { ".": { attr: attribute } },
										right: { Value: value },
									},
								},
							},
						],
					});
				},
			),
			RUNS,
		);
	});

	it("refuses reserved words and non-identifiers", () => {
		for (const name of CEDAR_RESERVED_WORDS)
			expect(() => quoteCedarIdent(name)).toThrow(UnsafeSourceNameError);
		expect(() => cedarEntityUid('User::"x"', "id")).toThrow(
			UnsafeSourceNameError,
		);
	});
});

describe("shell fragments", () => {
	const cases = fc.sample(
		fc.array(hostileText, { minLength: 1, maxLength: 3 }),
		{
			numRuns: 300,
			seed: 1218,
		},
	);

	for (const shell of ["bash", "sh"]) {
		it(`${shell} reads each quoted word back unchanged`, () => {
			const quotable = cases.map((words) =>
				words.filter((word) => !word.includes("\0")),
			);
			const variable = quoteShellVariable("HOBO_VALUE");
			const script = quotable
				.map(
					(words) =>
						`${variable}=${quoteShellString(words.join(""))}; printf '%s\\001' ${words.map(quoteShellString).join(" ")} "$${variable}"; printf '\\002'`,
				)
				.join("\n");
			const result = spawnSync(shell, ["-c", script], {
				encoding: "utf8",
				env: { PATH: process.env.PATH, LC_ALL: "C.UTF-8" },
			});
			expect(result.stderr).toBe("");
			const printed = result.stdout
				.split("\u0002")
				.slice(0, -1)
				.map((line) => line.split("\u0001").slice(0, -1));
			expect(printed).toEqual(
				quotable.map((words) => [
					...words.map((word) => Buffer.from(word).toString()),
					Buffer.from(words.join("")).toString(),
				]),
			);
		});
	}

	it("refuses values a shell word cannot hold", () => {
		expect(() => quoteShellString("a\0b")).toThrow(UnsafeSourceNameError);
		expect(() => quoteShellVariable("A B")).toThrow(UnsafeSourceNameError);
	});
});

describe("YAML fragments", () => {
	it("parse as the template with only the expected keys", () => {
		fc.assert(
			fc.property(hostileText, hostileText, hostileText, (key, value, item) => {
				const text = `${quoteYamlString(key)}: ${quoteYamlString(value)}\nitems:\n  - ${quoteYamlString(item)}\n`;
				const document = parseDocument(text, { uniqueKeys: false });
				expect(document.errors).toEqual([]);
				const parsed = document.toJS({ maxAliasCount: 0 });
				expect(Object.keys(parsed)).toEqual(
					key === "items" ? ["items"] : [key, "items"],
				);
				if (key !== "items") expect(parsed[key]).toBe(value);
				if (key !== "items") expect(parsed.items).toEqual([item]);
			}),
			RUNS,
		);
	});
});

describe("Safe* brands", () => {
	it("accept only values made by a quote function", () => {
		expectTypeOf(quoteTypeScriptIdent("Widget")).toEqualTypeOf<
			SafeIdent<"typescript">
		>();
		expectTypeOf<string>().not.toExtend<SafeIdent<"typescript">>();
		expectTypeOf<SafeLiteral<"shell">>().not.toExtend<SafeLiteral<"yaml">>();
		expectTypeOf<SafeIdent<"cedar">>().not.toExtend<SafeLiteral<"cedar">>();
	});
});
