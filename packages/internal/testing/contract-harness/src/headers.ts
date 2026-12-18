type Headers = Readonly<Record<string, string>>;

export interface HeaderMismatch {
	readonly name: string;
	readonly expected: string;
	readonly actual: string | undefined;
}

function headerValue(
	headers: Headers | undefined,
	name: string,
): string | undefined {
	const wanted = name.toLowerCase();
	for (const [key, value] of Object.entries(headers ?? {})) {
		if (key.toLowerCase() === wanted) return value;
	}
	return undefined;
}

export function firstHeaderMismatch(
	expected: Headers | undefined,
	actual: Headers | undefined,
): HeaderMismatch | undefined {
	for (const [name, value] of Object.entries(expected ?? {})) {
		const actualValue = headerValue(actual, name);
		if (actualValue !== value)
			return { name, expected: value, actual: actualValue };
	}
	return undefined;
}
