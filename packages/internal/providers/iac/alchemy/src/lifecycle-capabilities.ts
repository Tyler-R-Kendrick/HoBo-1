/* oxlint-disable anti-slop/no-runtime-typeof */
import { types } from "node:util";

export function captureMutableResourceTypes(
	value: readonly string[] | undefined,
): readonly string[] | undefined {
	if (value === undefined) return Object.freeze([]);
	try {
		if (
			types.isProxy(value) ||
			!Array.isArray(value) ||
			Object.getPrototypeOf(value) !== Array.prototype ||
			value.length > 256 ||
			Reflect.ownKeys(value).length !== value.length + 1
		)
			return undefined;
		const result: string[] = [];
		for (let index = 0; index < value.length; index++) {
			const entry = Object.getOwnPropertyDescriptor(value, String(index));
			if (
				!entry?.enumerable ||
				!Object.hasOwn(entry, "value") ||
				typeof entry.value !== "string" ||
				!/^[A-Za-z][A-Za-z0-9_.:-]{0,199}$/u.test(entry.value) ||
				result.includes(entry.value)
			)
				return undefined;
			result.push(entry.value);
		}
		return Object.freeze(result.sort());
	} catch {
		return undefined;
	}
}
/* oxlint-enable anti-slop/no-runtime-typeof */
