import {
	brandIdent,
	brandLiteral,
	hexEscape,
	type SafeIdent,
	type SafeLiteral,
	UnsafeSourceNameError,
} from "./brand.js";

const CEDAR_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/u;

export const CEDAR_RESERVED_WORDS: ReadonlySet<string> = new Set([
	"__cedar",
	"action",
	"context",
	"else",
	"false",
	"forbid",
	"has",
	"if",
	"in",
	"is",
	"like",
	"permit",
	"principal",
	"resource",
	"then",
	"true",
	"unless",
	"when",
]);

export function quoteCedarIdent(name: string): SafeIdent<"cedar"> {
	if (!CEDAR_IDENTIFIER.test(name))
		throw new UnsafeSourceNameError("cedar", "not-an-identifier", name);
	if (CEDAR_RESERVED_WORDS.has(name))
		throw new UnsafeSourceNameError("cedar", "reserved-word", name);
	return brandIdent(name);
}

export function quoteCedarEntityType(path: string): SafeIdent<"cedar"> {
	const segments = path.split("::");
	for (const segment of segments) quoteCedarIdent(segment);
	return brandIdent(segments.join("::"));
}

const CEDAR_STRING_ESCAPES = new Map([
	["\\", "\\\\"],
	['"', '\\"'],
	["\n", "\\n"],
	["\r", "\\r"],
	["\t", "\\t"],
	["\0", "\\0"],
]);

const ESCAPED_IN_CEDAR_STRING = /[\\"\p{Cc}\p{Cf}\u2028\u2029]/gu;
const LONE_SURROGATE = /\p{Surrogate}/u;

export function quoteCedarString(value: string): SafeLiteral<"cedar"> {
	if (LONE_SURROGATE.test(value))
		throw new UnsafeSourceNameError("cedar", "unrepresentable", value);
	return brandLiteral(
		`"${value.replace(
			ESCAPED_IN_CEDAR_STRING,
			(char) => CEDAR_STRING_ESCAPES.get(char) ?? `\\u{${hexEscape(char, 1)}}`,
		)}"`,
	);
}

export function cedarEntityUid(
	entityType: string,
	id: string,
): SafeLiteral<"cedar"> {
	return brandLiteral(
		`${quoteCedarEntityType(entityType)}::${quoteCedarString(id)}`,
	);
}
