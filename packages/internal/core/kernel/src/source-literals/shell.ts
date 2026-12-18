import {
	brandIdent,
	brandLiteral,
	type SafeIdent,
	type SafeLiteral,
	UnsafeSourceNameError,
} from "./brand.js";

const SHELL_VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*$/u;

export function quoteShellVariable(name: string): SafeIdent<"shell"> {
	if (!SHELL_VARIABLE.test(name))
		throw new UnsafeSourceNameError("shell", "not-an-identifier", name);
	return brandIdent(name);
}

export function quoteShellString(value: string): SafeLiteral<"shell"> {
	if (value.includes("\0"))
		throw new UnsafeSourceNameError("shell", "unrepresentable", value);
	return brandLiteral(`'${value.replaceAll("'", `'\\''`)}'`);
}

export function quoteShellWords(
	values: readonly string[],
): SafeLiteral<"shell"> {
	return brandLiteral(values.map(quoteShellString).join(" "));
}
