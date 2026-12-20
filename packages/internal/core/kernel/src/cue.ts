/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */
declare const parsedDefinition: unique symbol;

export type Parsed<Definition extends string, T> = T & {
	readonly [parsedDefinition]: Definition;
};

export type CueViolation = Readonly<{
	path: string;
	keyword: string;
	message: string;
}>;

export type CueCheck<Definition extends string, T> =
	| Readonly<{ ok: true; value: Parsed<Definition, T> }>
	| Readonly<{ ok: false; violations: readonly CueViolation[] }>;

type GeneratedValidatorError = Readonly<{
	instancePath?: string;
	keyword?: string;
	message?: string;
}>;

export type GeneratedValidator = ((value: unknown) => boolean) & {
	errors?: readonly GeneratedValidatorError[] | null;
};

export class CueConstraintError extends TypeError {
	readonly definition: string;
	readonly violations: readonly CueViolation[];

	constructor(definition: string, violations: readonly CueViolation[]) {
		super(
			`#${definition}: ${violations
				.map((violation) => `${violation.path || "/"} ${violation.message}`)
				.join("; ")}`,
		);
		this.name = "CueConstraintError";
		this.definition = definition;
		this.violations = violations;
	}
}

const LONE_SURROGATE =
	/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function pointer(path: string, segment: string | number): string {
	return `${path}/${String(segment).replaceAll("~", "~0").replaceAll("/", "~1")}`;
}

function jsonViolation(value: unknown, path: string): CueViolation | undefined {
	if (value === null || typeof value === "boolean") return undefined;
	if (typeof value === "string") {
		return LONE_SURROGATE.test(value)
			? { path, keyword: "utf8", message: "must be valid Unicode text" }
			: undefined;
	}
	if (typeof value === "number") {
		return Number.isFinite(value)
			? undefined
			: { path, keyword: "number", message: "must be a finite number" };
	}
	if (Array.isArray(value)) {
		for (let index = 0; index < value.length; index += 1) {
			if (!(index in value))
				return {
					path: pointer(path, index),
					keyword: "json",
					message: "must not be a hole",
				};
			const found = jsonViolation(value[index], pointer(path, index));
			if (found) return found;
		}
		return undefined;
	}
	if (typeof value === "object") {
		const prototype = Object.getPrototypeOf(value);
		if (prototype !== Object.prototype && prototype !== null)
			return { path, keyword: "json", message: "must be a plain object" };
		for (const [key, entry] of Object.entries(value)) {
			const at = pointer(path, key);
			if (LONE_SURROGATE.test(key))
				return {
					path: at,
					keyword: "utf8",
					message: "field name must be valid Unicode text",
				};
			const found = jsonViolation(entry, at);
			if (found) return found;
		}
		return undefined;
	}
	return { path, keyword: "json", message: `must not be ${typeof value}` };
}

function deepFreeze<T>(value: T): T {
	if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
		for (const entry of Object.values(value)) deepFreeze(entry);
		Object.freeze(value);
	}
	return value;
}

export type CueParser<Definition extends string, T> = Readonly<{
	definition: Definition;
	check(value: unknown): CueCheck<Definition, T>;
	parse(value: unknown): Parsed<Definition, T>;
}>;

/* @__NO_SIDE_EFFECTS__ */
export function cueParser<Definition extends string, T>(
	definition: Definition,
	validate: GeneratedValidator,
): CueParser<Definition, T> {
	const check = (value: unknown): CueCheck<Definition, T> => {
		const unrepresentable = jsonViolation(value, "");
		if (unrepresentable) return { ok: false, violations: [unrepresentable] };
		const copy: unknown = structuredClone(value);
		if (validate(copy))
			return { ok: true, value: deepFreeze(copy) as Parsed<Definition, T> };
		return {
			ok: false,
			violations: (validate.errors ?? []).map((error) => ({
				path: error.instancePath ?? "",
				keyword: error.keyword ?? "constraint",
				message: error.message ?? "violates the constraint",
			})),
		};
	};
	return Object.freeze({
		definition,
		check,
		parse(value: unknown): Parsed<Definition, T> {
			const result = check(value);
			if (result.ok) return result.value;
			throw new CueConstraintError(definition, result.violations);
		},
	});
}
