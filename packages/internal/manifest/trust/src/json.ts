const tagOf = Object.prototype.toString;

export function isTextValue<T>(value: T): value is T & string {
	return Object(value) !== value && tagOf.call(value) === "[object String]";
}

export function isNumberValue<T>(value: T): value is T & number {
	return Object(value) !== value && tagOf.call(value) === "[object Number]";
}

export function isBooleanValue<T>(value: T): value is T & boolean {
	return value === true || value === false;
}
