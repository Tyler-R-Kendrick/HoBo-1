import { types } from "node:util";
import type { ResourceLike } from "alchemy/Resource";
import type * as Effect from "effect/Effect";
import { AlchemyIacError } from "./errors.js";

const supportIsProxy = types.isProxy;
const supportIsArray = Array.isArray;
const supportDescriptor = Object.getOwnPropertyDescriptor;
const supportGetPrototype = Object.getPrototypeOf;
const supportObjectPrototype = Object.prototype;
const supportHasOwn = Object.hasOwn;
const supportOwnKeys = Reflect.ownKeys;
const supportApply = Reflect.apply;
const supportFreeze = Object.freeze;
const supportCreate = Object.create;
const supportDefine = Object.defineProperty;
const supportString = String;
const supportTrim = String.prototype.trim;
const supportRegexExec = RegExp.prototype.exec;
const SupportSet = Set;
const supportSetHas = SupportSet.prototype.has;
const supportSetAdd = SupportSet.prototype.add;
const supportSetDelete = SupportSet.prototype.delete;
const supportArrayPrototype = Array.prototype;
const supportArrayPush = Array.prototype.push;
const supportArraySome = Array.prototype.some;
const supportKeys = Object.keys;
const supportDescriptors = Object.getOwnPropertyDescriptors;
const supportSymbols = Object.getOwnPropertySymbols;
const supportFinite = Number.isFinite;
const supportNumber = Number;
const supportControlPattern = /[\p{Cc}]/u;
const supportIndexPattern = /^(0|[1-9][0-9]*)$/u;
const hasOwnDescriptor = Object.hasOwn;
const isProxy = types.isProxy;

export interface PrimitiveDeclaration {
	readonly kind: string;
	readonly name: string;
	readonly stableId: string;
	readonly declaredAllow: readonly string[];
	readonly dependsOn: readonly string[];
	readonly annotations: readonly {
		readonly provider: string;
		readonly option: string;
		readonly config: object;
	}[];
}

export interface BindleForAlchemy<Entrypoint, Requirements> {
	readonly name: string;
	readonly resources: Readonly<Record<string, PrimitiveDeclaration>>;
	readonly connectors?: Readonly<
		Record<string, { readonly kind: "connector" }>
	>;
	readonly edges: readonly { readonly from: string; readonly to: string }[];
	readonly requirements: Requirements;
	entrypoint(name: string): Entrypoint | undefined;
}

export interface AlchemyPrimitiveMapper<Entrypoint, Requirements, Services> {
	readonly resourceTypes: readonly string[];
	readonly bindingTypes?: readonly string[];
	readonly operations: readonly string[];
	readonly annotations: readonly string[];
	readonly bindsEntrypoint: boolean;

	readonly limitations?: readonly string[];
	readonly validateGraph?: (graph: AlchemyPrimitiveGraph<Requirements>) => void;
	readonly buildAfter?: (
		graph: AlchemyPrimitiveGraph<Requirements>,
		declaration: PrimitiveDeclaration,
	) => readonly string[];
	readonly validate?: (
		input: AlchemyPrimitiveInput<Entrypoint, Requirements>,
	) => void;
	readonly build: (
		input: AlchemyPrimitiveInput<Entrypoint, Requirements> & {
			readonly dependencies: Readonly<Record<string, ResourceLike>>;
			readonly bindingDependencies: Readonly<
				Record<string, AlchemyBindingValue>
			>;
			readonly dependencyResources?: Readonly<
				Record<string, readonly ResourceLike[]>
			>;
			readonly priorPrimitives?: Readonly<Record<string, ResourceLike>>;
			readonly priorDeclarations?: Readonly<
				Record<string, PrimitiveDeclaration>
			>;
			readonly graph?: AlchemyPrimitiveGraph<Requirements>;
		},
	) => Effect.Effect<
		AlchemyMappedPrimitive<Entrypoint, Services>,
		never,
		Services
	>;
}

export interface AlchemyPrimitiveGraph<Requirements> {
	readonly bindleName: string;
	readonly requirements: Requirements;
	readonly nodes: Readonly<
		Record<
			string,
			Readonly<{
				readonly declaration: PrimitiveDeclaration;
				readonly dependencies: readonly string[];
			}>
		>
	>;
}

export interface AlchemyPrimitiveInput<Entrypoint, Requirements> {
	readonly bindleName: string;
	readonly declaration: PrimitiveDeclaration;
	readonly requirements: Requirements;
	readonly entrypoint: Entrypoint | undefined;
	readonly dependencyDeclarations: Readonly<
		Record<string, PrimitiveDeclaration>
	>;
}

export interface AlchemyBindingValue {
	readonly type: string;
	readonly bindingId: string;
	readonly descriptor: object;
}

export interface AlchemyBindingPrimitive<Services = never>
	extends AlchemyBindingValue {
	readonly attach: (
		owner: ResourceLike,
	) => Effect.Effect<void, never, Services>;
}

export type AlchemyMappedPrimitive<Entrypoint, Services = never> =
	| {
			readonly primary: ResourceLike;
			readonly resources: readonly ResourceLike[];
			readonly sharedDependency?: string;
			readonly sharedPrimitive?: string;
			readonly binding?: never;
			readonly boundDependencies: readonly string[];
			readonly boundEntrypoint?: Entrypoint;
	  }
	| {
			readonly primary?: never;
			readonly resources: readonly [];
			readonly sharedDependency?: never;
			readonly sharedPrimitive?: never;
			readonly binding: AlchemyBindingPrimitive<Services>;
			readonly boundDependencies: readonly string[];
			readonly boundEntrypoint?: never;
	  };

export interface AlchemyBindleMapping {
	readonly primary: Readonly<Record<string, ResourceLike>>;
	readonly bindings: Readonly<Record<string, AlchemyBindingValue>>;
	readonly resources: readonly ResourceLike[];
}

export type AlchemyRequirementsDecision =
	| { readonly status: "supported" }
	| { readonly status: "unsupported"; readonly reason: string };

export interface AlchemyBindleOptions<Requirements> {
	readonly assessRequirements: (
		requirements: Requirements,
	) => AlchemyRequirementsDecision;
}

export interface AlchemyPrimitiveSupport {
	readonly kind: string;
	readonly status: "supported" | "partial" | "unsupported";
	readonly resourceTypes: readonly string[];
	readonly bindingTypes: readonly string[];
	readonly supportedOperations: readonly string[];
	readonly unsupportedOperations: readonly string[];
	readonly supportedAnnotations: readonly string[];
	readonly bindsEntrypoint: boolean;
	readonly limitations: readonly string[];
}

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof, anti-slop/no-reflect-apply */
function supportRecord(input: unknown): input is object {
	if (typeof input !== "object" || input === null || supportIsProxy(input))
		return false;
	const prototype = supportGetPrototype(input);
	return prototype === null || prototype === supportObjectPrototype;
}

function supportOwn(input: unknown, key: string): unknown {
	if (!supportRecord(input)) return undefined;
	const field = supportDescriptor(input, key);
	return field !== undefined &&
		supportHasOwn(field, "value") &&
		field.enumerable
		? field.value
		: undefined;
}

function appendSupportValue<Value>(items: Value[], value: Value): void {
	const field: PropertyDescriptor = supportCreate(null);
	field.value = value;
	field.enumerable = true;
	field.configurable = true;
	field.writable = true;
	supportDefine(items, supportString(items.length), supportFreeze(field));
}

function supportArray(input: unknown): readonly unknown[] | undefined {
	if (supportIsProxy(input) || !supportIsArray(input)) return undefined;
	const length = input.length;
	if (length > 256 || supportOwnKeys(input).length !== length + 1)
		return undefined;
	const values: unknown[] = [];
	for (let index = 0; index < length; index++) {
		const field = supportDescriptor(input, supportString(index));
		if (
			field === undefined ||
			!supportHasOwn(field, "value") ||
			!field.enumerable
		)
			return undefined;
		appendSupportValue(values, field.value);
	}
	return supportFreeze(values);
}

function supportName(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= 200 &&
		supportApply(supportTrim, value, []) === value &&
		supportApply(supportRegexExec, /[\p{Cc}]/u, [value]) === null
	);
}

export function supportNames(
	input: unknown,
	unique = false,
): readonly string[] | undefined {
	const values = supportArray(input);
	if (values === undefined) return undefined;
	const names: string[] = [];
	const seen = new SupportSet<string>();
	for (let index = 0; index < values.length; index++) {
		const value = values[index];
		if (
			!supportName(value) ||
			(unique && supportApply(supportSetHas, seen, [value]))
		)
			return undefined;
		supportApply(supportSetAdd, seen, [value]);
		appendSupportValue(names, value);
	}
	return supportFreeze(names);
}

interface CapturedSupportMapper {
	readonly resourceTypes: readonly string[];
	readonly bindingTypes: readonly string[];
	readonly operations: readonly string[];
	readonly annotations: readonly string[];
	readonly bindsEntrypoint: boolean;
	readonly limitations: readonly string[];
}

function supportOptionalNames(
	input: unknown,
	key: string,
): readonly string[] | undefined {
	if (!supportRecord(input)) return undefined;
	const field = supportDescriptor(input, key);
	if (field === undefined) return supportFreeze<string[]>([]);
	if (!supportHasOwn(field, "value") || !field.enumerable) return undefined;
	return field.value === undefined
		? supportFreeze<string[]>([])
		: supportNames(field.value);
}

export function supportCallable(value: unknown): boolean {
	return typeof value === "function" && !supportIsProxy(value);
}

function supportMapper(input: unknown): CapturedSupportMapper | undefined {
	const resourceTypes = supportNames(supportOwn(input, "resourceTypes"));
	const bindingTypes = supportOptionalNames(input, "bindingTypes");
	const operations = supportNames(supportOwn(input, "operations"));
	const annotations = supportNames(supportOwn(input, "annotations"));
	const bindsEntrypoint = supportOwn(input, "bindsEntrypoint");
	const build = supportOwn(input, "build");
	const limitations = supportOptionalNames(input, "limitations");
	if (
		resourceTypes === undefined ||
		bindingTypes === undefined ||
		(resourceTypes.length === 0 && bindingTypes.length === 0) ||
		operations === undefined ||
		annotations === undefined ||
		limitations === undefined ||
		typeof bindsEntrypoint !== "boolean" ||
		typeof build !== "function" ||
		supportIsProxy(build)
	)
		return undefined;
	return supportFreeze({
		resourceTypes,
		bindingTypes,
		operations,
		annotations,
		bindsEntrypoint,
		limitations,
	});
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof, anti-slop/no-reflect-apply */

export function describeAlchemyPrimitiveSupport<
	Entrypoint,
	Requirements,
	Services,
>(
	catalog: readonly {
		readonly factory: string;
		readonly allowVerbs: readonly string[];
	}[],
	mappers: Readonly<
		Record<string, AlchemyPrimitiveMapper<Entrypoint, Requirements, Services>>
	>,
): AlchemyPrimitiveSupport[] {
	const entries = supportArray(catalog);
	if (entries === undefined || !supportRecord(mappers))
		throw new AlchemyIacError(
			"BINDLE_INVALID",
			"primitive catalog must be bounded and unique",
		);
	const report: AlchemyPrimitiveSupport[] = [];
	const kinds = new SupportSet<string>();
	for (let index = 0; index < entries.length; index++) {
		const entry = entries[index];
		const kind = supportOwn(entry, "factory");
		const verbs = supportNames(supportOwn(entry, "allowVerbs"), true);
		if (
			!supportName(kind) ||
			verbs === undefined ||
			supportApply(supportSetHas, kinds, [kind])
		)
			throw new AlchemyIacError(
				"BINDLE_INVALID",
				"primitive catalog must be bounded and unique",
			);
		supportApply(supportSetAdd, kinds, [kind]);
		const mapper = supportMapper(supportOwn(mappers, kind));
		const operations = new SupportSet<string>();
		if (mapper !== undefined)
			for (let position = 0; position < mapper.operations.length; position++) {
				const operation = mapper.operations[position];
				if (operation !== undefined)
					supportApply(supportSetAdd, operations, [operation]);
			}
		const supportedOperations: string[] = [];
		const unsupportedOperations: string[] = [];
		for (let position = 0; position < verbs.length; position++) {
			const verb = verbs[position];
			if (verb === undefined)
				throw new AlchemyIacError(
					"BINDLE_INVALID",
					"primitive verb is unavailable",
				);
			appendSupportValue(
				supportApply(supportSetHas, operations, [verb])
					? supportedOperations
					: unsupportedOperations,
				verb,
			);
		}
		appendSupportValue(
			report,
			supportFreeze({
				kind,
				status:
					mapper === undefined
						? "unsupported"
						: unsupportedOperations.length === 0 &&
								mapper.limitations.length === 0
							? "supported"
							: "partial",
				resourceTypes: mapper?.resourceTypes ?? supportFreeze<string[]>([]),
				bindingTypes: mapper?.bindingTypes ?? supportFreeze<string[]>([]),
				supportedOperations: supportFreeze(supportedOperations),
				unsupportedOperations: supportFreeze(unsupportedOperations),
				supportedAnnotations:
					mapper?.annotations ?? supportFreeze<string[]>([]),
				bindsEntrypoint: mapper?.bindsEntrypoint ?? false,
				limitations: mapper?.limitations ?? supportFreeze<string[]>([]),
			}),
		);
	}
	return report;
}

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type */
export function validName(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= 200 &&
		supportApply(supportTrim, value, []) === value &&
		supportApply(supportRegexExec, supportControlPattern, [value]) === null
	);
}

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type */
export function snapshotData<T>(input: T): T {
	const ancestors = new SupportSet<object>();
	let remaining = 16_384;
	let characters = 0;
	function copy(value: unknown, depth: number): unknown {
		if (--remaining < 0 || depth > 32) throw new Error("data exceeds limits");
		if (value === null || typeof value === "boolean") return value;
		if (typeof value === "number") {
			if (!supportFinite(value)) throw new Error("invalid number");
			return value;
		}
		if (typeof value === "string") {
			characters += value.length;
			if (value.length > 65_536 || characters > 1_048_576)
				throw new Error("data exceeds string limits");
			return value;
		}
		if (
			typeof value !== "object" ||
			isProxy(value) ||
			supportApply(supportSetHas, ancestors, [value])
		)
			throw new Error("data is not an acyclic data value");
		const proto = supportGetPrototype(value);
		if (
			(!supportIsArray(value) &&
				proto !== supportObjectPrototype &&
				proto !== null) ||
			(supportIsArray(value) && proto !== supportArrayPrototype) ||
			supportSymbols(value).length !== 0
		)
			throw new Error("data has unsupported properties");
		supportApply(supportSetAdd, ancestors, [value]);
		try {
			const properties = supportDescriptors(value);
			if (supportIsArray(value)) {
				if (
					value.length > 1024 ||
					supportApply(supportArraySome, supportKeys(properties), [
						(key: string) =>
							key !== "length" &&
							(supportApply(supportRegexExec, supportIndexPattern, [key]) ===
								null ||
								supportNumber(key) >= value.length),
					])
				)
					throw new Error("array is not bounded data");
				const result: unknown[] = [];
				for (let index = 0; index < value.length; index++) {
					const key = supportString(index);
					const item = hasOwnDescriptor(properties, key)
						? properties[key]
						: undefined;
					if (
						item === undefined ||
						!hasOwnDescriptor(item, "value") ||
						!item.enumerable
					)
						throw new Error("array contains a hole or accessor");
					supportApply(supportArrayPush, result, [copy(item.value, depth + 1)]);
				}
				return supportFreeze(result);
			}
			const keys = supportKeys(properties);
			if (keys.length > 256) throw new Error("object exceeds limits");
			const result: Record<string, unknown> = supportCreate(proto);
			for (let index = 0; index < keys.length; index++) {
				const key = keys[index];
				if (key === undefined) throw new Error("invalid key");
				const item = properties[key];
				if (
					!validName(key) ||
					item === undefined ||
					!hasOwnDescriptor(item, "value") ||
					!item.enumerable
				)
					throw new Error("object contains an accessor or invalid key");
				supportDefine(result, key, {
					value: copy(item.value, depth + 1),
					enumerable: true,
					configurable: true,
					writable: true,
				});
			}
			return supportFreeze(result);
		} finally {
			supportApply(supportSetDelete, ancestors, [value]);
		}
	}
	try {
		// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion
		return copy(input, 0) as T;
	} catch {
		throw new AlchemyIacError(
			"BINDLE_INVALID",
			"bindle data must be bounded immutable data",
		);
	}
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type */
