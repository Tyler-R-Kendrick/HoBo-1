/**
 * `@hobo/manifest-round-trip` — the cross-manifest verification package.
 *
 * Each of the four manifest packages proves its own shape round-trips against
 * its own fixtures. None of them can prove the thing that actually matters
 * after a decomposition: that the shape which moved is *the same shape* the
 * package it moved out of still hands to its callers, and that the packages
 * still compose. That is this package's only job, and it is why nothing
 * depends on it.
 *
 * It deliberately does **not** depend on `@hobo/cloud`. `@hobo/cloud` is a
 * layer-3 application package; an edge to it from here is an
 * `outward-dependency` the boundary gate refuses. Cloud's committed fixtures
 * and its pinned digests are therefore read as *data* — the JSON from
 * `packages/cloud/test/fixtures/`, the digest constants out of the text of
 * cloud's own test files — which is stricter than importing them would be,
 * because a copied constant cannot drift from the file it was copied from
 * while a read one can.
 *
 * Parse, don't validate. {@link RoundTripReport} is the parsed derived domain
 * type this package produces; `data-models/round_trip_report.proto` is its wire
 * form and `data-models/round_trip_report.cue` the constraint set.
 * {@link parseRoundTripReport} is the only way to obtain one — it is branded,
 * so a raw record cannot be cast into a report and no reader re-validates.
 *
 * ### Where this sits in the event architecture
 *
 * Nowhere, and that is the point worth stating rather than eliding. A
 * decomposition check is not a command and produces no event: no actor handles
 * it, nothing is appended to the event store, no projection folds it into a
 * materialized view or a read store, and no snapshot records it. It runs in
 * CI, over source text and committed fixtures, and its output is a report a
 * human reads. A verification package that started writing to a stream would
 * be a verification package that can change what it verifies.
 */

import { createHash } from "node:crypto";

export const ROUND_TRIP_REPORT_SCHEMA = "hobo.manifest-round-trip/v1" as const;

export const CHECK_OUTCOMES = [
	"single-declaration",
	"parity",
	"divergent",
] as const;

export type CheckOutcome = (typeof CHECK_OUTCOMES)[number];

declare const roundTripReportBrand: unique symbol;

// domain-view:
export type ManifestCheck = {
	readonly typeName: string;
	/** The package that owns it now, e.g. `@hobo/manifest-declaration`. */
	readonly owner: string;
	readonly upstream: string;
	readonly outcome: CheckOutcome;
	readonly detail: string;
};

// domain-view:
export type RoundTripReport = {
	readonly schema: typeof ROUND_TRIP_REPORT_SCHEMA;
	readonly checks: readonly ManifestCheck[];
	readonly [roundTripReportBrand]: "RoundTripReport";
};

export type ReportHash = `sha256:${string}`;

export class RoundTripReportError extends Error {
	readonly code = "INVALID_ROUND_TRIP_REPORT" as const;
	readonly path: string;

	constructor(path: string, detail: string) {
		super(`invalid round trip report at ${path}: ${detail}`);
		this.name = "RoundTripReportError";
		this.path = path;
	}
}

const TYPE_NAME_FIELD = "shape";

const CHECK_KEYS = [
	TYPE_NAME_FIELD,
	"owner",
	"upstream",
	"outcome",
	"detail",
] as const;

const tagOf = Object.prototype.toString;

type JsonValue =
	| string
	| number
	| boolean
	| null
	| readonly JsonValue[]
	| JsonObject;

interface JsonObject {
	readonly [key: string]: JsonValue;
}

function isJsonObject<T>(value: T): value is T & JsonObject {
	return (
		value !== null &&
		value !== undefined &&
		!Array.isArray(value) &&
		tagOf.call(value) === "[object Object]"
	);
}

function isJsonString<T>(value: T): value is T & string {
	return tagOf.call(value) === "[object String]";
}

function fail(path: string, detail: string): never {
	throw new RoundTripReportError(path, detail);
}

function objectAt<T>(value: T, path: string): JsonObject {
	if (!isJsonObject(value)) {
		fail(path, `expected an object, got ${describe(value)}`);
	}
	return value;
}

function runtimeKind<T>(value: T): string {
	if (value instanceof Function) return "function";
	if (Object(value) === value) return "object";
	return tagOf.call(value).slice("[object ".length, -1).toLowerCase();
}

function describe<T>(value: T): string {
	if (value === null) return "null";
	if (value === undefined) return "undefined";
	if (Array.isArray(value)) return "an array";
	return `${runtimeKind(value)} ${JSON.stringify(value)}`;
}

function nonEmptyString(source: JsonObject, key: string, path: string): string {
	const field = Object.getOwnPropertyDescriptor(source, key);
	if (field === undefined) fail(`${path}.${key}`, "is required");
	const value: JsonValue | undefined = field.value;
	if (!isJsonString(value)) {
		fail(`${path}.${key}`, `expected a string, got ${describe(value)}`);
	}
	if (value.length === 0) fail(`${path}.${key}`, "must not be empty");
	return value;
}

function isCheckOutcome(value: string): value is CheckOutcome {
	return CHECK_OUTCOMES.some((outcome) => outcome === value);
}

function parseCheck(input: JsonValue, path: string): ManifestCheck {
	const source = objectAt(input, path);
	for (const key of Object.keys(source)) {
		if (!CHECK_KEYS.some((known) => known === key)) {
			fail(`${path}.${key}`, "is not a field of ManifestCheck");
		}
	}
	const outcome = nonEmptyString(source, "outcome", path);
	if (!isCheckOutcome(outcome)) {
		fail(
			`${path}.outcome`,
			`expected one of ${CHECK_OUTCOMES.join(", ")}, got ${JSON.stringify(outcome)}`,
		);
	}
	return Object.freeze({
		typeName: nonEmptyString(source, TYPE_NAME_FIELD, path),
		owner: nonEmptyString(source, "owner", path),
		upstream: nonEmptyString(source, "upstream", path),
		outcome,
		detail: nonEmptyString(source, "detail", path),
	});
}

export function parseRoundTripReport<T>(input: T): RoundTripReport {
	const source = objectAt(input, "$");
	for (const key of Object.keys(source)) {
		if (key !== "schema" && key !== "checks") {
			fail(`$.${key}`, "is not a field of RoundTripReport");
		}
	}
	const schema = nonEmptyString(source, "schema", "$");
	if (schema !== ROUND_TRIP_REPORT_SCHEMA) {
		fail(
			"$.schema",
			`expected ${JSON.stringify(ROUND_TRIP_REPORT_SCHEMA)}, got ${JSON.stringify(schema)}`,
		);
	}
	if (!Object.hasOwn(source, "checks")) fail("$.checks", "is required");
	const rawChecks = source.checks;
	if (!Array.isArray(rawChecks)) {
		fail("$.checks", `expected an array, got ${describe(rawChecks)}`);
	}
	if (rawChecks.length === 0) {
		fail(
			"$.checks",
			"must not be empty; a report with no checks proves nothing",
		);
	}
	const checks: ManifestCheck[] = [];
	const seen = new Set<string>();
	for (const [index, raw] of rawChecks.entries()) {
		const check = parseCheck(raw, `$.checks[${index}]`);
		if (seen.has(check.typeName)) {
			fail(
				`$.checks[${index}].${TYPE_NAME_FIELD}`,
				`duplicates ${JSON.stringify(check.typeName)}`,
			);
		}
		seen.add(check.typeName);
		checks.push(check);
	}
	return Object.freeze({
		schema: ROUND_TRIP_REPORT_SCHEMA,
		checks: Object.freeze(checks),
	}) as RoundTripReport;
}

function checkRecord(check: ManifestCheck): JsonObject {
	return {
		[TYPE_NAME_FIELD]: check.typeName,
		owner: check.owner,
		upstream: check.upstream,
		outcome: check.outcome,
		detail: check.detail,
	};
}

function sortKeys(value: JsonValue): JsonValue {
	if (Array.isArray(value)) return value.map(sortKeys);
	if (isJsonObject(value)) {
		const out: { [key: string]: JsonValue } = Object.create(null);
		for (const key of Object.keys(value).sort())
			out[key] = sortKeys(value[key] ?? null);
		return out;
	}
	return value;
}

/**
 * Canonical, key-sorted serialization.
 *
 * `Array.prototype.sort`'s default comparator, not `localeCompare` — the same
 * choice `@hobo/manifest-plan` makes and for the same reason: the two disagree
 * on keys differing only in case, and a digest that depends on ICU collation is
 * not reproducible across runtimes. The keys here are fixed, so the two agree
 * today; pinning the comparator is what keeps that true.
 */
export function canonicalRoundTripReportJson(report: RoundTripReport): string {
	return JSON.stringify(
		sortKeys({ schema: report.schema, checks: report.checks.map(checkRecord) }),
	);
}

export function hashRoundTripReport(report: RoundTripReport): ReportHash {
	return `sha256:${createHash("sha256")
		.update(canonicalRoundTripReportJson(report))
		.digest("hex")}`;
}
