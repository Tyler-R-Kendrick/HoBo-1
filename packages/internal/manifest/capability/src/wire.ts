/**
 * The wire form of the capability manifest, and the only place the schema in
 * `data-models/` is executable.
 *
 * A `.proto` nobody encodes against is documentation. These functions are the
 * mapping the tests round-trip through, so a field that the schema cannot
 * carry fails a test instead of being discovered by a consumer.
 *
 * Two rules govern everything here.
 *
 * **Decoding never re-parses.** `fromCapabilityRequirementWire` reconstructs
 * the value from the wire alone; it does not call
 * {@link parseCapabilityRequirement}. If it did, every default the parse
 * boundary applies would be re-derived on the way back, and a wire form that
 * had dropped `portability.requireExportProfile` entirely would still
 * round-trip green. The round trip has to be able to fail.
 *
 * **Presence is preserved, in both directions.** `tsconfig.base.json` sets
 * `exactOptionalPropertyTypes`, so an absent property and a property holding
 * `undefined` are different values. Optional scalars are omitted rather than
 * zeroed, and optional *lists* travel inside a {@link WireStringList} wrapper,
 * because proto3's bare `repeated` cannot tell an absent list from an empty
 * one. That distinction is not academic: the registry digest is computed with
 * `JSON.stringify`, which omits an `undefined` property and emits `[]` for an
 * empty array, so conflating them changes a digest that twelve committed
 * golden offers under `packages/recipes/test/golden/` carry.
 */
import type {
	CapabilityProfileDescriptor,
	EvidenceSourceRef,
	FeatureDescriptor,
	GuaranteeDescriptor,
	ProfileMaturity,
} from "./descriptor.js";
import type { BindleRuntime, RealizationKind } from "./ids.js";
import {
	isJsonArray,
	isJsonBoolean,
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
} from "./json.js";
import type {
	CapabilityRequirement,
	ProfileConstraint,
	StructuredFeatureRequirementInput,
	StructuredGuaranteeRequirementInput,
	WeightedPreference,
} from "./requirement.js";

export class CapabilityWireError extends Error {
	readonly code = "INVALID_CAPABILITY_WIRE" as const;

	constructor(message: string) {
		super(message);
		this.name = "CapabilityWireError";
	}
}

export type WireStringList = { readonly values: readonly string[] };

export type WireProfileConstraint = {
	readonly profile_id: string;
	readonly version_range: string;
};

export type WireWeightedPreference = WireProfileConstraint & {
	readonly weight: number;
};

export type WireRuntimeRequirement = {
	readonly required?: string;
	readonly allowed: readonly string[];
	readonly preferred: readonly string[];
};

export type WireRealizationAllowance = {
	readonly native: boolean;
	readonly pack: boolean;
	readonly bridge: boolean;
};

export type WireRequirementValue =
	| { readonly bool_value: boolean }
	| { readonly int_value: string }
	| { readonly double_value: number }
	| { readonly string_value: string }
	| { readonly string_set_value: WireStringList };

export type WireStructuredFeatureRequirement = {
	readonly key: string;
	readonly operator: string;
	readonly value: WireRequirementValue;
	readonly necessity: string;
};

export type WireStructuredGuaranteeRequirement = {
	readonly key: string;
	readonly operator: string;
	readonly value: WireRequirementValue;
};

export type WirePortabilityRequirement = {
	readonly require_standard_binding: boolean;
	readonly require_export_profile: boolean;
	readonly required_migration_profiles: readonly string[];
};

export type WireCapabilityRequirement = {
	readonly required_profiles: readonly WireProfileConstraint[];
	readonly preferred_profiles: readonly WireWeightedPreference[];
	readonly prohibited_profiles: readonly WireProfileConstraint[];
	readonly runtime: WireRuntimeRequirement;
	readonly realization: WireRealizationAllowance;
	readonly features: readonly WireStructuredFeatureRequirement[];
	readonly guarantees: readonly WireStructuredGuaranteeRequirement[];
	readonly portability: WirePortabilityRequirement;
	readonly trust_ref?: string;
};

export type WireEvidenceSourceRef = {
	readonly url: string;
	readonly checked_at: string;
	readonly note?: string;
};

export type WireFeatureDescriptor = {
	readonly key: string;
	readonly description: string;
	readonly value_kind: string;
	readonly enum_values?: WireStringList;
};

export type WireGuaranteeDescriptor = WireFeatureDescriptor;

export type WireCapabilityProfileDescriptor = {
	readonly schema_version: string;
	readonly id: string;
	readonly primitive: string;
	readonly display_name: string;
	readonly description: string;
	readonly refines: readonly string[];
	readonly conflicts_with?: WireStringList;
	readonly requires?: WireStringList;
	readonly requirement_schema_ref: string;
	readonly conformance_suite_ref: string;
	readonly features: readonly WireFeatureDescriptor[];
	readonly guarantees: readonly WireGuaranteeDescriptor[];
	readonly maturity: string;
	readonly source_refs: readonly WireEvidenceSourceRef[];
};

export type WireCapabilityProfileCatalog = {
	readonly schema_version: typeof CAPABILITY_PROFILE_CATALOG_SCHEMA_VERSION;
	readonly profiles: readonly WireCapabilityProfileDescriptor[];
};

export const CAPABILITY_PROFILE_CATALOG_SCHEMA_VERSION =
	"hobo.capability-profile-catalog/v1";

const FEATURE_OPERATORS = [
	"equals",
	"at-least",
	"at-most",
	"one-of",
	"includes-all",
] as const;
const GUARANTEE_OPERATORS = ["equals", "at-least", "one-of"] as const;
const NECESSITIES = ["required", "preferred"] as const;
const FEATURE_VALUE_KINDS = [
	"boolean",
	"enum",
	"integer",
	"semver-range",
	"string-set",
] as const;
const GUARANTEE_VALUE_KINDS = ["boolean", "enum", "integer"] as const;
const MATURITIES = ["stable", "preview", "experimental"] as const;

function fail(message: string): never {
	throw new CapabilityWireError(message);
}

function member<T extends string>(
	value: JsonValue | undefined,
	allowed: readonly T[],
	field: string,
): T {
	const known = allowed.find((entry) => entry === value);
	if (known === undefined) {
		fail(
			`${field} must be one of ${allowed.map((entry) => JSON.stringify(entry)).join(", ")}, received ${JSON.stringify(value)}`,
		);
	}
	return known;
}

function text(value: JsonValue | undefined, field: string): string {
	if (!isJsonString(value)) {
		fail(`${field} must be a string, received ${JSON.stringify(value)}`);
	}
	return value;
}

function flag(value: JsonValue | undefined, field: string): boolean {
	if (!isJsonBoolean(value)) {
		fail(`${field} must be a boolean, received ${JSON.stringify(value)}`);
	}
	return value;
}

function textList(
	value: JsonValue | undefined,
	field: string,
): readonly string[] {
	return list(value, field).map((entry, index) =>
		text(entry, `${field}[${index}]`),
	);
}

function record<T>(value: T, field: string): JsonObject {
	if (!isJsonObject(value)) {
		fail(`${field} must be an object, received ${JSON.stringify(value)}`);
	}
	return value;
}

function list(
	value: JsonValue | undefined,
	field: string,
): readonly JsonValue[] {
	if (!isJsonArray(value)) {
		fail(`${field} must be an array, received ${JSON.stringify(value)}`);
	}
	return value;
}

function stringListOf(
	values: readonly string[] | undefined,
): WireStringList | undefined {
	return values === undefined ? undefined : { values: [...values] };
}

function fromStringList(
	value: JsonValue | undefined,
	field: string,
): readonly string[] | undefined {
	if (value === undefined) return undefined;
	const wrapper = record(value, field);
	return textList(wrapper.values, `${field}.values`);
}

function toWireValue(
	value: boolean | number | string | readonly string[],
	field: string,
): WireRequirementValue {
	if (isJsonBoolean(value)) return { bool_value: value };
	if (isJsonString(value)) return { string_value: value };
	if (isJsonNumber(value)) {
		if (!Number.isFinite(value)) {
			fail(
				`${field} is ${String(value)}; a non-finite requirement value has no wire encoding and no meaning as a threshold`,
			);
		}
		if (Number.isSafeInteger(value)) return { int_value: String(value) };
		return { double_value: value };
	}
	if (isJsonArray(value)) {
		return { string_set_value: { values: [...value] } };
	}
	return fail(
		`${field} must be a boolean, number, string, or string array, received ${JSON.stringify(value)}`,
	);
}

function fromWireValue(
	value: JsonValue | undefined,
	field: string,
): boolean | number | string | readonly string[] {
	const wrapper = record(value, field);
	const keys = Object.keys(wrapper);
	if (keys.length !== 1) {
		fail(
			`${field} must hold exactly one of bool_value/int_value/double_value/string_value/string_set_value, received ${keys.length} (${keys.join(", ")})`,
		);
	}
	if ("bool_value" in wrapper) {
		return flag(wrapper.bool_value, `${field}.bool_value`);
	}
	if ("string_value" in wrapper) {
		return text(wrapper.string_value, `${field}.string_value`);
	}
	if ("string_set_value" in wrapper) {
		const values = fromStringList(
			wrapper.string_set_value,
			`${field}.string_set_value`,
		);
		return values === undefined
			? fail(`${field}.string_set_value is absent`)
			: values;
	}
	if ("int_value" in wrapper) {
		const raw = text(wrapper.int_value, `${field}.int_value`);
		if (!/^-?\d+$/u.test(raw)) {
			fail(
				`${field}.int_value must be a decimal integer string (the proto3 JSON mapping for int64), received ${JSON.stringify(raw)}`,
			);
		}
		const parsed = Number(raw);
		if (!Number.isSafeInteger(parsed)) {
			fail(
				`${field}.int_value ${raw} is outside the range a JavaScript number represents exactly; decoding it would silently change the threshold`,
			);
		}
		return parsed;
	}
	if ("double_value" in wrapper) {
		const raw = wrapper.double_value;
		if (!isJsonNumber(raw) || !Number.isFinite(raw)) {
			fail(
				`${field}.double_value must be a finite number, received ${JSON.stringify(raw)}`,
			);
		}
		return raw;
	}
	return fail(
		`${field} names no known RequirementValue arm: ${JSON.stringify(keys[0])}`,
	);
}

function toWireConstraint(value: ProfileConstraint): WireProfileConstraint {
	return { profile_id: value.profileId, version_range: value.versionRange };
}

function fromWireConstraint(
	value: JsonValue,
	field: string,
): ProfileConstraint {
	const entry = record(value, field);
	return {
		profileId: text(
			entry.profile_id,
			`${field}.profile_id`,
		) as ProfileConstraint["profileId"],
		versionRange: text(entry.version_range, `${field}.version_range`),
	};
}

function toWireRuntime(
	runtime: CapabilityRequirement["runtime"],
): WireRuntimeRequirement {
	const allowed = [...runtime.allowed];
	const preferred = [...runtime.preferred];
	return runtime.required === undefined
		? { allowed, preferred }
		: { required: runtime.required, allowed, preferred };
}

/**
 * Encode a parsed capability requirement.
 *
 * Field order matches the message declaration order in
 * `data-models/capability_requirement.proto`, which is also the key order
 * {@link parseCapabilityRequirement} returns — so a decoded requirement is
 * byte-identical under `JSON.stringify`, not merely deep-equal.
 */
export function toCapabilityRequirementWire(
	value: CapabilityRequirement,
): WireCapabilityRequirement {
	const wire = {
		required_profiles: value.requiredProfiles.map(toWireConstraint),
		preferred_profiles: value.preferredProfiles.map((entry) => ({
			...toWireConstraint(entry),
			weight: entry.weight,
		})),
		prohibited_profiles: value.prohibitedProfiles.map(toWireConstraint),
		runtime: toWireRuntime(value.runtime),
		realization: {
			native: value.realization.native,
			pack: value.realization.pack,
			bridge: value.realization.bridge,
		},
		features: value.features.map((entry, index) => ({
			key: entry.key,
			operator: entry.operator,
			value: toWireValue(entry.value, `features[${index}].value`),
			necessity: entry.necessity,
		})),
		guarantees: value.guarantees.map((entry, index) => ({
			key: entry.key,
			operator: entry.operator,
			value: toWireValue(entry.value, `guarantees[${index}].value`),
		})),
		portability: {
			require_standard_binding: value.portability.requireStandardBinding,
			require_export_profile: value.portability.requireExportProfile,
			required_migration_profiles: [
				...value.portability.requiredMigrationProfiles,
			],
		},
	};
	return value.trustRef === undefined
		? wire
		: { ...wire, trust_ref: value.trustRef };
}

function fromWireRuntime(
	value: JsonValue | undefined,
): CapabilityRequirement["runtime"] {
	const runtimeWire = record(value, "runtime");
	const required = runtimeWire.required;
	const allowed = textList(
		runtimeWire.allowed,
		"runtime.allowed",
	) as readonly BindleRuntime[];
	const preferred = textList(
		runtimeWire.preferred,
		"runtime.preferred",
	) as readonly BindleRuntime[];
	return required === undefined
		? { allowed, preferred }
		: {
				required: text(required, "runtime.required") as BindleRuntime,
				allowed,
				preferred,
			};
}

function fromWireWeight(value: JsonValue | undefined, field: string): number {
	if (!isJsonNumber(value) || !Number.isInteger(value) || value < 0) {
		fail(
			`${field}.weight must be a non-negative integer, received ${JSON.stringify(value)}`,
		);
	}
	return value;
}

/**
 * Decode a capability requirement from its wire form.
 *
 * Deliberately does not call {@link parseCapabilityRequirement}: re-parsing
 * would re-derive every default and make a lossy encoder look lossless.
 */
export function fromCapabilityRequirementWire<T>(
	wire: T,
): CapabilityRequirement {
	const root = record(wire, "CapabilityRequirement");

	const requiredProfiles = list(
		root.required_profiles,
		"required_profiles",
	).map((entry, index) =>
		fromWireConstraint(entry, `required_profiles[${index}]`),
	);
	if (requiredProfiles.length === 0) {
		fail("required_profiles must name at least one profile");
	}

	const preferredProfiles: WeightedPreference[] = list(
		root.preferred_profiles,
		"preferred_profiles",
	).map((entry, index) => {
		const field = `preferred_profiles[${index}]`;
		const parsed = fromWireConstraint(entry, field);
		const weight = fromWireWeight(record(entry, field).weight, field);
		return { ...parsed, weight };
	});

	const prohibitedProfiles = list(
		root.prohibited_profiles,
		"prohibited_profiles",
	).map((entry, index) =>
		fromWireConstraint(entry, `prohibited_profiles[${index}]`),
	);

	const runtime = fromWireRuntime(root.runtime);

	const realizationWire = record(root.realization, "realization");
	const realization = {
		native: flag(realizationWire.native, "realization.native"),
		pack: flag(realizationWire.pack, "realization.pack"),
		bridge: flag(realizationWire.bridge, "realization.bridge"),
	} satisfies Readonly<Record<RealizationKind, boolean>>;

	const features: StructuredFeatureRequirementInput[] = list(
		root.features,
		"features",
	).map((entry, index) => {
		const field = `features[${index}]`;
		const item = record(entry, field);
		return {
			key: text(item.key, `${field}.key`),
			operator: member(item.operator, FEATURE_OPERATORS, `${field}.operator`),
			value: fromWireValue(item.value, `${field}.value`),
			necessity: member(item.necessity, NECESSITIES, `${field}.necessity`),
		};
	});

	const guarantees: StructuredGuaranteeRequirementInput[] = list(
		root.guarantees,
		"guarantees",
	).map((entry, index) => {
		const field = `guarantees[${index}]`;
		const item = record(entry, field);
		return {
			key: text(item.key, `${field}.key`),
			operator: member(item.operator, GUARANTEE_OPERATORS, `${field}.operator`),
			value: fromWireValue(item.value, `${field}.value`),
		};
	});

	const portabilityWire = record(root.portability, "portability");
	const trustRef = root.trust_ref;

	const requirement = {
		requiredProfiles,
		preferredProfiles,
		prohibitedProfiles,
		runtime,
		realization,
		features,
		guarantees,
		portability: {
			requireStandardBinding: flag(
				portabilityWire.require_standard_binding,
				"portability.require_standard_binding",
			),
			requireExportProfile: flag(
				portabilityWire.require_export_profile,
				"portability.require_export_profile",
			),
			requiredMigrationProfiles: textList(
				portabilityWire.required_migration_profiles,
				"portability.required_migration_profiles",
			),
		},
	};
	return trustRef === undefined
		? requirement
		: { ...requirement, trustRef: text(trustRef, "trust_ref") };
}

function toWireSourceRef(value: EvidenceSourceRef): WireEvidenceSourceRef {
	const ref = { url: value.url, checked_at: value.checkedAt };
	return value.note === undefined ? ref : { ...ref, note: value.note };
}

function toWireDescriptor(
	value: FeatureDescriptor | GuaranteeDescriptor,
): WireFeatureDescriptor {
	const enumValues = stringListOf(value.enumValues);
	const descriptor = {
		key: value.key,
		description: value.description,
		value_kind: value.valueKind,
	};
	return enumValues === undefined
		? descriptor
		: { ...descriptor, enum_values: enumValues };
}

export function toCapabilityProfileDescriptorWire(
	value: CapabilityProfileDescriptor,
): WireCapabilityProfileDescriptor {
	const conflictsWith = stringListOf(value.conflictsWith);
	const requires = stringListOf(value.requires);
	const head = {
		schema_version: value.schemaVersion,
		id: value.id,
		primitive: value.primitive,
		display_name: value.displayName,
		description: value.description,
		refines: [...value.refines],
	};
	const withConflicts =
		conflictsWith === undefined
			? head
			: { ...head, conflicts_with: conflictsWith };
	const withRequires =
		requires === undefined ? withConflicts : { ...withConflicts, requires };
	return {
		...withRequires,
		requirement_schema_ref: value.requirementSchemaRef,
		conformance_suite_ref: value.conformanceSuiteRef,
		features: value.features.map(toWireDescriptor),
		guarantees: value.guarantees.map(toWireDescriptor),
		maturity: value.maturity,
		source_refs: value.sourceRefs.map(toWireSourceRef),
	};
}

function fromWireDescriptor<Kind extends string>(
	entry: JsonValue,
	field: string,
	valueKinds: readonly Kind[],
) {
	const item = record(entry, field);
	const enumValues = fromStringList(item.enum_values, `${field}.enum_values`);
	const descriptor = {
		key: text(item.key, `${field}.key`),
		description: text(item.description, `${field}.description`),
		valueKind: member(item.value_kind, valueKinds, `${field}.value_kind`),
	};
	return enumValues === undefined ? descriptor : { ...descriptor, enumValues };
}

function fromWireSourceRef(entry: JsonValue, field: string): EvidenceSourceRef {
	const item = record(entry, field);
	const note = item.note;
	const ref = {
		url: text(item.url, `${field}.url`),
		checkedAt: text(item.checked_at, `${field}.checked_at`),
	};
	return note === undefined
		? ref
		: { ...ref, note: text(note, `${field}.note`) };
}

export function fromCapabilityProfileDescriptorWire<T>(
	wire: T,
): CapabilityProfileDescriptor {
	const root = record(wire, "CapabilityProfileDescriptor");
	const schemaVersion = text(root.schema_version, "schema_version");
	if (schemaVersion !== "hobo.capability-profile/v1") {
		fail(
			`schema_version must be "hobo.capability-profile/v1", received ${JSON.stringify(schemaVersion)}`,
		);
	}
	const conflictsWith = fromStringList(root.conflicts_with, "conflicts_with");
	const requires = fromStringList(root.requires, "requires");
	const sourceRefs = list(root.source_refs, "source_refs").map((entry, index) =>
		fromWireSourceRef(entry, `source_refs[${index}]`),
	);
	if (sourceRefs.length === 0) {
		fail(`${schemaVersion} descriptor must cite at least one evidence source`);
	}

	const head = {
		schemaVersion: "hobo.capability-profile/v1" as const,
		id: text(root.id, "id"),
		primitive: member(
			root.primitive,
			[
				"web",
				"api",
				"service",
				"data",
				"kv",
				"bucket",
				"queue",
				"topic",
				"secretRef",
				"webhook",
			] as const,
			"primitive",
		),
		displayName: text(root.display_name, "display_name"),
		description: text(root.description, "description"),
		refines: textList(root.refines, "refines"),
	};
	const withConflicts =
		conflictsWith === undefined ? head : { ...head, conflictsWith };
	const withRequires =
		requires === undefined ? withConflicts : { ...withConflicts, requires };
	return {
		...withRequires,
		requirementSchemaRef: text(
			root.requirement_schema_ref,
			"requirement_schema_ref",
		),
		conformanceSuiteRef: text(
			root.conformance_suite_ref,
			"conformance_suite_ref",
		),
		features: list(root.features, "features").map((entry, index) =>
			fromWireDescriptor(entry, `features[${index}]`, FEATURE_VALUE_KINDS),
		),
		guarantees: list(root.guarantees, "guarantees").map((entry, index) =>
			fromWireDescriptor(entry, `guarantees[${index}]`, GUARANTEE_VALUE_KINDS),
		),
		maturity: member(root.maturity, MATURITIES, "maturity") as ProfileMaturity,
		sourceRefs,
	};
}

export function toCapabilityProfileCatalogWire(
	profiles: readonly CapabilityProfileDescriptor[],
): WireCapabilityProfileCatalog {
	return {
		schema_version: CAPABILITY_PROFILE_CATALOG_SCHEMA_VERSION,
		profiles: profiles.map(toCapabilityProfileDescriptorWire),
	};
}

export function fromCapabilityProfileCatalogWire<T>(
	wire: T,
): readonly CapabilityProfileDescriptor[] {
	const root = record(wire, "CapabilityProfileCatalog");
	const schemaVersion = text(root.schema_version, "schema_version");
	if (schemaVersion !== CAPABILITY_PROFILE_CATALOG_SCHEMA_VERSION) {
		fail(
			`schema_version must be ${JSON.stringify(CAPABILITY_PROFILE_CATALOG_SCHEMA_VERSION)}, received ${JSON.stringify(schemaVersion)}`,
		);
	}
	return list(root.profiles, "profiles").map((entry) =>
		fromCapabilityProfileDescriptorWire(entry),
	);
}
