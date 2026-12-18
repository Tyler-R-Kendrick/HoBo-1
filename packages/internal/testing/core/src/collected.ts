const tagOf = Object.prototype.toString;

export type CollectedInvocable = (...args: string[]) => CollectedValue;

export type CollectedValue =
	| string
	| number
	| boolean
	| bigint
	| symbol
	| null
	| undefined
	| CollectedInvocable
	| readonly CollectedValue[]
	| CollectedRecord;

export interface CollectedRecord {
	readonly [key: string]: CollectedValue;
}

export function isCollectedText<T>(value: T): value is T & string {
	return tagOf.call(value) === "[object String]";
}

export function isInvocable<T>(value: T): value is T & CollectedInvocable {
	return value instanceof Function;
}

export function isCollectedRecord<T>(value: T): value is T & CollectedRecord {
	return (
		Object(value) === value && !Array.isArray(value) && !isInvocable(value)
	);
}
