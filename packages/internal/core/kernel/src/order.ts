declare const orderBrand: unique symbol;

type Branded<Representation, Name extends string> = Representation & {
	readonly [orderBrand]: Name;
};

export type Ordering = -1 | 0 | 1;

export type Instant = Branded<number, "Instant">;

export type Sequence = Branded<number, "Sequence">;

export type Semver = Branded<string, "Semver">;

export type KeySegment = string | number | bigint;

export type KeyTuple = Branded<readonly KeySegment[], "KeyTuple">;

const ISO_INSTANT =
	/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:\d{2})$/u;

const SEMVER =
	/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u;

const NUMERIC_IDENTIFIER = /^(?:0|[1-9]\d*)$/u;

function ordering(negative: boolean, positive: boolean): Ordering {
	if (negative) return -1;
	return positive ? 1 : 0;
}

export function compareCodeUnits(left: string, right: string): Ordering {
	return ordering(left < right, left > right);
}

function compareFiniteNumbers(left: number, right: number): Ordering {
	return ordering(left < right, left > right);
}

function daysInMonth(year: number, month: number): number {
	return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function isoInstantMilliseconds(text: string): number {
	const match = ISO_INSTANT.exec(text);
	if (match === null) {
		throw new RangeError(
			`instant must be ISO-8601 with an offset: ${JSON.stringify(text)}`,
		);
	}
	const [
		,
		yearText,
		monthText,
		dayText,
		hourText,
		minuteText,
		secondText,
		fraction,
		zone,
	] = match;
	const year = Number(yearText);
	const month = Number(monthText);
	const day = Number(dayText);
	const hour = Number(hourText);
	const minute = Number(minuteText);
	const second = Number(secondText ?? "0");
	const milliseconds = Number((fraction ?? "").padEnd(3, "0").slice(0, 3));
	const offsetMinutes =
		zone === "Z" || zone === undefined
			? 0
			: (zone.startsWith("-") ? -1 : 1) *
				(Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4, 6)));
	if (
		month < 1 ||
		month > 12 ||
		day < 1 ||
		day > daysInMonth(year, month) ||
		hour > 23 ||
		minute > 59 ||
		second > 59 ||
		Math.abs(offsetMinutes) > 18 * 60
	) {
		throw new RangeError(
			`instant is not a calendar time: ${JSON.stringify(text)}`,
		);
	}
	const utc = new Date(0);
	utc.setUTCFullYear(year, month - 1, day);
	utc.setUTCHours(hour, minute, second, milliseconds);
	return utc.getTime() - offsetMinutes * 60_000;
}

export function instant(milliseconds: number): Instant {
	if (!Number.isFinite(milliseconds)) {
		throw new RangeError(
			`instant must be a finite number of milliseconds: ${String(milliseconds)}`,
		);
	}
	return (milliseconds === 0 ? 0 : milliseconds) as Instant;
}

export function parseInstant(text: string): Instant {
	return instant(isoInstantMilliseconds(text));
}

export function compareInstants(left: Instant, right: Instant): Ordering {
	return compareFiniteNumbers(left, right);
}

export function sequence(value: number): Sequence {
	if (!Number.isSafeInteger(value)) {
		throw new RangeError(`sequence must be a safe integer: ${String(value)}`);
	}
	return (value === 0 ? 0 : value) as Sequence;
}

export function compareSequences(left: Sequence, right: Sequence): Ordering {
	return compareFiniteNumbers(left, right);
}

interface SemverParts {
	readonly core: readonly [string, string, string];
	readonly prerelease: readonly string[];
	readonly build: string | undefined;
}

function semverParts(text: string): SemverParts {
	const match = SEMVER.exec(text);
	if (match === null)
		throw new RangeError(
			`version is not SemVer 2.0.0: ${JSON.stringify(text)}`,
		);
	const [, major = "", minor = "", patch = "", prerelease, build] = match;
	return {
		core: [major, minor, patch],
		prerelease: prerelease === undefined ? [] : prerelease.split("."),
		build,
	};
}

export function semver(text: string): Semver {
	semverParts(text);
	return text as Semver;
}

function compareNumericIdentifiers(left: string, right: string): Ordering {
	return (
		compareFiniteNumbers(left.length, right.length) ||
		compareCodeUnits(left, right)
	);
}

function comparePrereleaseIdentifiers(left: string, right: string): Ordering {
	const leftNumeric = NUMERIC_IDENTIFIER.test(left);
	const rightNumeric = NUMERIC_IDENTIFIER.test(right);
	if (leftNumeric && rightNumeric)
		return compareNumericIdentifiers(left, right);
	if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
	return compareCodeUnits(left, right);
}

function comparePrerelease(
	left: readonly string[],
	right: readonly string[],
): Ordering {
	if (left.length === 0 || right.length === 0) {
		return compareFiniteNumbers(right.length, left.length);
	}
	const shared = Math.min(left.length, right.length);
	for (let index = 0; index < shared; index += 1) {
		const result = comparePrereleaseIdentifiers(
			left[index] ?? "",
			right[index] ?? "",
		);
		if (result !== 0) return result;
	}
	return compareFiniteNumbers(left.length, right.length);
}

function compareBuild(
	left: string | undefined,
	right: string | undefined,
): Ordering {
	if (left === right) return 0;
	if (left === undefined) return -1;
	if (right === undefined) return 1;
	return compareCodeUnits(left, right);
}

export function compareSemver(left: Semver, right: Semver): Ordering {
	const a = semverParts(left);
	const b = semverParts(right);
	for (let index = 0; index < 3; index += 1) {
		const result = compareNumericIdentifiers(
			a.core[index] ?? "",
			b.core[index] ?? "",
		);
		if (result !== 0) return result;
	}
	return (
		comparePrerelease(a.prerelease, b.prerelease) ||
		compareBuild(a.build, b.build)
	);
}

function isText(segment: KeySegment): segment is string {
	return segment === String(segment);
}

function isUnorderedNumber(segment: KeySegment): boolean {
	return (
		Number.isNaN(segment) ||
		segment === Number.POSITIVE_INFINITY ||
		segment === Number.NEGATIVE_INFINITY
	);
}

export function keyTuple(...segments: readonly KeySegment[]): KeyTuple {
	const invalid = segments.find(isUnorderedNumber);
	if (invalid !== undefined)
		throw new RangeError(`key segment must be finite: ${String(invalid)}`);
	return Object.freeze(
		segments.map((segment) => (segment === 0 ? 0 : segment)),
	) as KeyTuple;
}

function segmentRank(segment: KeySegment): number {
	if (isText(segment)) return 2;
	return Number.isFinite(segment) ? 0 : 1;
}

function compareSegments(left: KeySegment, right: KeySegment): Ordering {
	const leftRank = segmentRank(left);
	const rightRank = segmentRank(right);
	if (isText(left) && isText(right)) return compareCodeUnits(left, right);
	if (leftRank === 2 || rightRank === 2)
		return compareFiniteNumbers(leftRank, rightRank);
	return (
		ordering(left < right, left > right) ||
		compareFiniteNumbers(leftRank, rightRank)
	);
}

export function compareKeyTuples(left: KeyTuple, right: KeyTuple): Ordering {
	const shared = Math.min(left.length, right.length);
	for (let index = 0; index < shared; index += 1) {
		const result = compareSegments(left[index] ?? "", right[index] ?? "");
		if (result !== 0) return result;
	}
	return compareFiniteNumbers(left.length, right.length);
}
