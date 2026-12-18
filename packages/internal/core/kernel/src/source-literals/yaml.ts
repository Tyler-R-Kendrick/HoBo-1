import { brandLiteral, hexEscape, type SafeLiteral } from "./brand.js";

const YAML_ESCAPES = new Map([
	["\\", "\\\\"],
	['"', '\\"'],
	["\n", "\\n"],
	["\r", "\\r"],
	["\t", "\\t"],
	["\0", "\\0"],
]);

const ESCAPED_IN_YAML_STRING =
	/[\\"\p{Cc}\p{Cf}\u2028\u2029\uFFFE\uFFFF]|\p{Surrogate}/gu;

function escapeYamlChar(char: string): string {
	const named = YAML_ESCAPES.get(char);
	if (named !== undefined) return named;
	return char.length === 2
		? `\\U${hexEscape(char, 8)}`
		: `\\u${hexEscape(char, 4)}`;
}

export function quoteYamlString(value: string): SafeLiteral<"yaml"> {
	return brandLiteral(
		`"${value.replace(ESCAPED_IN_YAML_STRING, escapeYamlChar)}"`,
	);
}
