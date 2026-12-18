import {
	brandIdent,
	brandLiteral,
	hexEscape,
	type SafeIdent,
	type SafeLiteral,
	UnsafeSourceNameError,
} from "./brand.js";

const ASCII_IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/u;

export const TYPESCRIPT_RESERVED_WORDS: ReadonlySet<string> = new Set([
	"abstract",
	"accessor",
	"any",
	"arguments",
	"as",
	"assert",
	"asserts",
	"async",
	"await",
	"bigint",
	"boolean",
	"break",
	"case",
	"catch",
	"class",
	"const",
	"constructor",
	"continue",
	"debugger",
	"declare",
	"default",
	"delete",
	"do",
	"else",
	"enum",
	"eval",
	"export",
	"extends",
	"false",
	"finally",
	"for",
	"from",
	"function",
	"get",
	"global",
	"if",
	"implements",
	"import",
	"in",
	"infer",
	"instanceof",
	"interface",
	"intrinsic",
	"is",
	"keyof",
	"let",
	"module",
	"namespace",
	"never",
	"new",
	"null",
	"number",
	"object",
	"of",
	"out",
	"override",
	"package",
	"private",
	"protected",
	"public",
	"readonly",
	"require",
	"return",
	"satisfies",
	"set",
	"static",
	"string",
	"super",
	"switch",
	"symbol",
	"this",
	"throw",
	"true",
	"try",
	"type",
	"typeof",
	"undefined",
	"unique",
	"unknown",
	"using",
	"var",
	"void",
	"while",
	"with",
	"yield",
]);

export const TYPESCRIPT_GLOBALS: ReadonlySet<string> = new Set([
	"AbortController",
	"AbortSignal",
	"AggregateError",
	"Array",
	"ArrayBuffer",
	"ArrayBufferLike",
	"ArrayBufferView",
	"ArrayLike",
	"AsyncDisposable",
	"AsyncDisposableStack",
	"AsyncGenerator",
	"AsyncGeneratorFunction",
	"AsyncIterable",
	"AsyncIterableIterator",
	"AsyncIterator",
	"Atomics",
	"Awaited",
	"BigInt",
	"BigInt64Array",
	"BigUint64Array",
	"Blob",
	"Boolean",
	"Buffer",
	"Capitalize",
	"ConstructorParameters",
	"DataView",
	"Date",
	"Disposable",
	"DisposableStack",
	"Element",
	"Error",
	"EvalError",
	"Event",
	"EventTarget",
	"Exclude",
	"Extract",
	"FinalizationRegistry",
	"Float16Array",
	"Float32Array",
	"Float64Array",
	"FormData",
	"Function",
	"Generator",
	"GeneratorFunction",
	"Headers",
	"Infinity",
	"InstanceType",
	"Int16Array",
	"Int32Array",
	"Int8Array",
	"Intl",
	"Iterable",
	"IterableIterator",
	"Iterator",
	"JSON",
	"Lowercase",
	"Map",
	"Math",
	"NaN",
	"NoInfer",
	"NodeJS",
	"NonNullable",
	"Number",
	"Object",
	"Omit",
	"OmitThisParameter",
	"Parameters",
	"Partial",
	"Pick",
	"Promise",
	"PromiseLike",
	"PropertyKey",
	"Proxy",
	"RangeError",
	"ReadableStream",
	"Readonly",
	"ReadonlyArray",
	"ReadonlyMap",
	"ReadonlySet",
	"Record",
	"ReferenceError",
	"Reflect",
	"RegExp",
	"Request",
	"Required",
	"Response",
	"ReturnType",
	"Set",
	"SharedArrayBuffer",
	"String",
	"SuppressedError",
	"Symbol",
	"SyntaxError",
	"TemplateStringsArray",
	"TextDecoder",
	"TextEncoder",
	"ThisParameterType",
	"ThisType",
	"TransformStream",
	"TypeError",
	"URIError",
	"URL",
	"URLSearchParams",
	"Uint16Array",
	"Uint32Array",
	"Uint8Array",
	"Uint8ClampedArray",
	"Uncapitalize",
	"Uppercase",
	"WeakKey",
	"WeakMap",
	"WeakRef",
	"WeakSet",
	"WebAssembly",
	"WritableStream",
	"__dirname",
	"__filename",
	"clearInterval",
	"clearTimeout",
	"console",
	"crypto",
	"decodeURI",
	"decodeURIComponent",
	"encodeURI",
	"encodeURIComponent",
	"escape",
	"exports",
	"fetch",
	"globalThis",
	"isFinite",
	"isNaN",
	"navigator",
	"parseFloat",
	"parseInt",
	"performance",
	"process",
	"queueMicrotask",
	"self",
	"setInterval",
	"setTimeout",
	"structuredClone",
	"unescape",
	"window",
]);

function refuseTypeScriptName(name: string, taken: ReadonlySet<string>): void {
	if (!ASCII_IDENTIFIER.test(name))
		throw new UnsafeSourceNameError("typescript", "not-an-identifier", name);
	if (TYPESCRIPT_RESERVED_WORDS.has(name))
		throw new UnsafeSourceNameError("typescript", "reserved-word", name);
	if (TYPESCRIPT_GLOBALS.has(name))
		throw new UnsafeSourceNameError("typescript", "shadows-global", name);
	if (taken.has(name))
		throw new UnsafeSourceNameError("typescript", "taken", name);
}

const NO_NAMES: ReadonlySet<string> = new Set();

export function isTypeScriptBindingName(
	name: string,
	taken: ReadonlySet<string> = NO_NAMES,
): boolean {
	return (
		ASCII_IDENTIFIER.test(name) &&
		!TYPESCRIPT_RESERVED_WORDS.has(name) &&
		!TYPESCRIPT_GLOBALS.has(name) &&
		!taken.has(name)
	);
}

export function quoteTypeScriptIdent(
	name: string,
	taken: ReadonlySet<string> = NO_NAMES,
): SafeIdent<"typescript"> {
	refuseTypeScriptName(name, taken);
	return brandIdent(name);
}

const STRING_ESCAPES = new Map([
	["\\", "\\\\"],
	['"', '\\"'],
	["\n", "\\n"],
	["\r", "\\r"],
	["\t", "\\t"],
	["\b", "\\b"],
	["\f", "\\f"],
	["\v", "\\v"],
]);

const ESCAPED_IN_STRING = /[\\"\p{Cc}\u2028\u2029\p{Cf}]|\p{Surrogate}/gu;

function escapeTypeScriptChar(char: string): string {
	return STRING_ESCAPES.get(char) ?? `\\u{${hexEscape(char, 1)}}`;
}

export function quoteTypeScriptString(
	value: string,
): SafeLiteral<"typescript"> {
	return brandLiteral(
		`"${value.replace(ESCAPED_IN_STRING, escapeTypeScriptChar)}"`,
	);
}

export function quoteTypeScriptPropertyName(
	name: string,
): SafeIdent<"typescript"> | SafeLiteral<"typescript"> {
	return ASCII_IDENTIFIER.test(name) && name !== "__proto__"
		? brandIdent(name)
		: quoteTypeScriptString(name);
}

const COMMENT_BREAKERS = /\*\/|[\p{Cc}\u2028\u2029]/gu;

export function quoteTypeScriptCommentLine(
	text: string,
): SafeLiteral<"typescript"> {
	return brandLiteral(
		text.replace(COMMENT_BREAKERS, (match) =>
			match === "*/" ? "*\\/" : match === "\t" ? "\t" : " ",
		),
	);
}
