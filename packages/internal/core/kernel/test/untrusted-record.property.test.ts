import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	findScreenedKey,
	isUntrustedList,
	isUntrustedRecord,
	parseUntrustedJson,
	parseUntrustedRecord,
	parseUntrustedValue,
	screenKeys,
	toNullPrototypeJson,
	UntrustedRecordError,
	type UntrustedValue,
} from "../src/untrusted-record.js";

const CHECK = { seed: 1214, numRuns: 400 };
const MEMBER_KEYS = [
	"__proto__",
	"constructor",
	"prototype",
	"toString",
	"hasOwnProperty",
] as const;
const memberKeys: ReadonlySet<string> = new Set(MEMBER_KEYS);
const isMemberKey = (key: string) => memberKeys.has(key);

type Model =
	| {
			readonly kind: "scalar";
			readonly value: string | number | boolean | null;
	  }
	| { readonly kind: "list"; readonly items: readonly Model[] }
	| {
			readonly kind: "record";
			readonly entries: readonly (readonly [string, Model])[];
	  };

const key = fc.oneof(
	fc.constantFrom(...MEMBER_KEYS),
	fc.string({ maxLength: 6 }),
	fc.constantFrom("0", "1", "10", ""),
);

const { model } = fc.letrec<{ model: Model }>((tie) => ({
	model: fc.oneof(
		{ depthSize: "small", withCrossShrink: true },
		fc
			.oneof(
				fc.string({ maxLength: 4 }),
				fc.integer(),
				fc.double({ noNaN: true, noDefaultInfinity: true }),
				fc.boolean(),
				fc.constant(null),
			)
			.map((value): Model => ({ kind: "scalar", value })),
		fc
			.array(tie("model"), { maxLength: 4 })
			.map((items): Model => ({ kind: "list", items })),
		fc
			.array(fc.tuple(key, tie("model")), { maxLength: 6 })
			.map((entries): Model => ({ kind: "record", entries })),
	),
}));
const recordModel = fc
	.array(fc.tuple(key, model), { maxLength: 6 })
	.map((entries): Model => ({ kind: "record", entries }));

function jsonText(node: Model): string {
	if (node.kind === "scalar") return JSON.stringify(node.value);
	if (node.kind === "list") return `[${node.items.map(jsonText).join(",")}]`;
	return `{${node.entries
		.map(([name, child]) => `${JSON.stringify(name)}:${jsonText(child)}`)
		.join(",")}}`;
}

type Reference =
	| string
	| number
	| boolean
	| null
	| readonly Reference[]
	| ReadonlyMap<string, Reference>;

function reference(node: Model): Reference {
	if (node.kind === "scalar") return Object.is(node.value, -0) ? 0 : node.value;
	if (node.kind === "list") return node.items.map(reference);
	const map = new Map<string, Reference>();
	for (const [name, child] of node.entries) map.set(name, reference(child));
	return map;
}

function referenceLookup(
	value: Reference,
	path: readonly string[],
): Reference | undefined {
	let current: Reference | undefined = value;
	for (const segment of path) {
		if (current instanceof Map) current = current.get(segment);
		else if (Array.isArray(current)) current = current[Number(segment)];
		else return undefined;
	}
	return current;
}

function referenceScreen(value: Reference, path = ""): string[] {
	const prefix = path === "" ? "" : `${path}.`;
	if (value instanceof Map)
		return [...value].flatMap(([name, child]) => [
			...(isMemberKey(name) ? [`${prefix}${name}`] : []),
			...referenceScreen(child, `${prefix}${name}`),
		]);
	if (Array.isArray(value))
		return value.flatMap((child, index) =>
			referenceScreen(child, `${prefix}${index}`),
		);
	return [];
}

function referencePaths(value: Reference, path: readonly string[] = []) {
	const paths: (readonly string[])[] = [path];
	if (value instanceof Map)
		for (const [name, child] of value)
			paths.push(...referencePaths(child, [...path, name]));
	else if (Array.isArray(value))
		for (const [index, child] of value.entries())
			paths.push(...referencePaths(child, [...path, String(index)]));
	return paths;
}

function parsedLookup(
	value: UntrustedValue,
	path: readonly string[],
): UntrustedValue | undefined {
	let current: UntrustedValue | undefined = value;
	for (const segment of path) {
		if (isUntrustedRecord(current)) current = current.get(segment);
		else if (isUntrustedList(current)) current = current[Number(segment)];
		else return undefined;
	}
	return current;
}

function asReference(value: UntrustedValue): Reference {
	if (isUntrustedRecord(value))
		return new Map(
			[...value].map(([name, child]) => [name, asReference(child)]),
		);
	if (isUntrustedList(value)) return value.map(asReference);
	return value;
}

function probes(value: Reference): (readonly string[])[] {
	return referencePaths(value).flatMap((path) => [
		path,
		...MEMBER_KEYS.map((name) => [...path, name]),
	]);
}

function nullPrototypeLookup<T>(value: T, path: readonly string[]) {
	let current: T | undefined = value;
	for (const segment of path) {
		if (
			current === null ||
			current === undefined ||
			Object(current) !== current
		)
			return { found: false } as const;
		if (!Object.hasOwn(Object(current), segment))
			return { found: false } as const;
		current = Object.getOwnPropertyDescriptor(Object(current), segment)?.value;
	}
	return { found: true, value: current } as const;
}

describe("untrusted records against a Map reference model", () => {
	it("every lookup, including member-named keys at any depth, agrees with the model", () => {
		fc.assert(
			fc.property(model, (node) => {
				const expected = reference(node);
				const parsed = parseUntrustedJson(jsonText(node));
				for (const path of probes(expected)) {
					const want = referenceLookup(expected, path);
					const got = parsedLookup(parsed, path);
					expect(got === undefined ? undefined : asReference(got)).toEqual(
						want,
					);
				}
			}),
			CHECK,
		);
	});

	it("every screen finds exactly the member-named keys the model holds", () => {
		fc.assert(
			fc.property(model, (node) => {
				const parsed = parseUntrustedJson(jsonText(node));
				const expected = referenceScreen(reference(node)).sort();
				expect([...screenKeys(parsed, isMemberKey)].sort()).toEqual(expected);
				const first = findScreenedKey(parsed, isMemberKey);
				if (expected.length === 0) expect(first).toBeUndefined();
				else expect(expected).toContain(first);
			}),
			CHECK,
		);
	});

	it("null-prototype JSON holds own data exactly where the model does", () => {
		fc.assert(
			fc.property(recordModel, (node) => {
				const expected = reference(node);
				const json = toNullPrototypeJson(
					parseUntrustedRecord(JSON.parse(jsonText(node))),
				);
				for (const path of probes(expected)) {
					const want = referenceLookup(expected, path);
					const got = nullPrototypeLookup(json, path);
					expect(got.found).toBe(want !== undefined);
					if (
						got.found &&
						want !== undefined &&
						!(want instanceof Map) &&
						!Array.isArray(want)
					)
						expect(got.value).toEqual(want);
					if (want instanceof Map)
						expect(
							Object.getPrototypeOf(got.found ? got.value : null),
						).toBeNull();
				}
			}),
			CHECK,
		);
	});
});

interface CyclicRecord {
	self?: CyclicRecord;
}

describe("parseUntrustedValue refusals", () => {
	it.each([
		["undefined", { a: undefined }],
		["a function", { a: () => 1 }],
		["a class instance", { a: new Date(0) }],
		["a bigint", { a: 1n }],
		["a non-finite number", { a: Number.POSITIVE_INFINITY }],
		["a sparse array", { a: Object.assign([], { 0: 1, 2: 3, length: 3 }) }],
		["a symbol key", { [Symbol("s")]: 1 }],
		[
			"an accessor",
			Object.defineProperty({}, "a", { get: () => 1, enumerable: true }),
		],
	])("refuses %s", (_label, input) => {
		expect(() => parseUntrustedValue(input)).toThrow(UntrustedRecordError);
	});

	it("refuses a cycle", () => {
		const cyclic: CyclicRecord = {};
		cyclic.self = cyclic;
		expect(() => parseUntrustedValue(cyclic)).toThrow(/cyclic/);
	});

	it("refuses a top-level list where a record is required", () => {
		expect(() => parseUntrustedRecord([])).toThrow(/expected a record/);
	});

	it("refuses malformed JSON text", () => {
		expect(() => parseUntrustedJson("{")).toThrow(UntrustedRecordError);
	});
});
