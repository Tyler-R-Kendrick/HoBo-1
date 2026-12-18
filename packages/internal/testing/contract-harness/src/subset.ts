const tagOf = Object.prototype.toString;

interface ComparedRecord {
	readonly [key: string]: ComparedValue;
}

type ComparedValue =
	| string
	| number
	| boolean
	| bigint
	| symbol
	| null
	| undefined
	| ((...args: never[]) => void)
	| readonly ComparedValue[]
	| ComparedRecord;

function isComparedRecord<T>(value: T): value is T & ComparedRecord {
	return (
		Object(value) === value &&
		!Array.isArray(value) &&
		!(value instanceof Function)
	);
}

function strictlyEqual<Value>(left: Value, right: Value): boolean {
	return left === right;
}

function runtimeKind<T>(value: T): string {
	if (value instanceof Function) return "function";
	if (Object(value) === value) return "object";
	return tagOf.call(value);
}

interface SubsetRules {
	readonly exactArrayLength: boolean;
	readonly ownKeysOnly: boolean;
}

const RECURSIVE_SUBSET: SubsetRules = {
	exactArrayLength: false,
	ownKeysOnly: false,
};

const PACT_BODY: SubsetRules = {
	exactArrayLength: true,
	ownKeysOnly: true,
};

export function isRecursiveSubset<Expected, Actual>(
	expected: Expected,
	actual: Actual,
	path = "$",
): boolean {
	return matchesSubset(expected, actual, path, RECURSIVE_SUBSET);
}

export function matchesPactBody<Expected, Actual>(
	expected: Expected,
	actual: Actual,
	path = "$",
): boolean {
	return matchesSubset(expected, actual, path, PACT_BODY);
}

function matchesSubset<Expected, Actual>(
	expected: Expected,
	actual: Actual,
	path: string,
	rules: SubsetRules,
): boolean {
	if (strictlyEqual<Expected | Actual>(expected, actual)) {
		return true;
	}

	if (expected === null || expected === undefined) {
		return false;
	}

	if (runtimeKind(expected) !== runtimeKind(actual)) {
		return false;
	}

	if (Array.isArray(expected)) {
		if (!Array.isArray(actual)) {
			return false;
		}
		const lengthMatches = rules.exactArrayLength
			? expected.length === actual.length
			: expected.length <= actual.length;
		if (!lengthMatches) {
			return false;
		}
		return expected.every((item, index) =>
			matchesSubset(item, actual[index], `${path}[${index}]`, rules),
		);
	}

	if (isComparedRecord(expected)) {
		if (!isComparedRecord(actual)) {
			return false;
		}
		return Object.keys(expected).every(
			(key) =>
				(!rules.ownKeysOnly || Object.hasOwn(actual, key)) &&
				matchesSubset(expected[key], actual[key], `${path}.${key}`, rules),
		);
	}

	return false;
}

export function subsetMismatchPath<Expected, Actual>(
	expected: Expected,
	actual: Actual,
	path = "$",
): string | undefined {
	if (isRecursiveSubset(expected, actual, path)) {
		return undefined;
	}

	if (!isComparedRecord(expected) || !isComparedRecord(actual)) {
		return path;
	}

	for (const key of Object.keys(expected)) {
		const childPath = `${path}.${key}`;
		if (!(key in actual)) {
			return childPath;
		}
		const nested = subsetMismatchPath(expected[key], actual[key], childPath);
		if (nested) {
			return nested;
		}
	}

	return path;
}
