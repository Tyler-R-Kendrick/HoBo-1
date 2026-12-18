const define = Object.defineProperty;
const sort = Array.prototype.sort;
const apply = Reflect.apply;
const NativeString = String;

export function appendBounded<T>(items: T[], value: T): void {
	define(items, NativeString(items.length), {
		value,
		enumerable: true,
		configurable: true,
		writable: true,
	});
}
export function mapBounded<T, U>(
	items: readonly T[],
	fn: (value: T, index: number) => U,
): U[] {
	const result: U[] = [];
	for (let i = 0; i < items.length; i++)
		appendBounded(result, fn(items[i] as T, i));
	return result;
}
export function someBounded<T>(
	items: readonly T[],
	fn: (value: T, index: number) => boolean,
): boolean {
	for (let i = 0; i < items.length; i++) if (fn(items[i] as T, i)) return true;
	return false;
}
export function everyBounded<T>(
	items: readonly T[],
	fn: (value: T, index: number) => boolean,
): boolean {
	return !someBounded(items, (value, index) => !fn(value, index));
}
export function findBounded<T>(
	items: readonly T[],
	fn: (value: T) => boolean,
): T | undefined {
	for (let i = 0; i < items.length; i++) {
		const value = items[i] as T;
		if (fn(value)) return value;
	}
	return undefined;
}
export function includesBounded<T>(items: readonly T[], target: T): boolean {
	return someBounded(items, (value) => value === target);
}
export function filterBounded<T>(
	items: readonly T[],
	fn: (value: T) => boolean,
): T[] {
	const result: T[] = [];
	for (let i = 0; i < items.length; i++) {
		const value = items[i] as T;
		if (fn(value)) appendBounded(result, value);
	}
	return result;
}
export function sortedBounded<T>(items: readonly T[]): T[] {
	const result = mapBounded(items, (value) => value);
	apply(sort, result, []);
	return result;
}
