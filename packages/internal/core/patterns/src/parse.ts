// Parse, don't validate: untrusted catalog JSON and CLI queries become
// parsed derived types (generated PatternManifest / PatternSearchRequest).
// Search is a command; receipts are events. This package is not an actor host —
// there is no event-store, materialized view/projection, snapshot, or read store.
// Catalog files are the source of truth; SQLite is a derived index.

import { create } from "@bufbuild/protobuf";

import {
	EffectKind,
	ParameterKind,
	PatternKind,
	type PatternManifest,
	PatternManifestSchema,
	PatternMaturity,
	type PatternParameter,
	PatternParameterSchema,
	type PatternProvenance,
	PatternProvenanceSchema,
	type PatternRendering,
	PatternRenderingSchema,
	type PatternSearchRequest,
	PatternSearchRequestSchema,
	RenderingKind,
	type StructuralEffect,
	StructuralEffectSchema,
	WritePolicy,
} from "./_generated/patterns_pb.js";
import {
	isJsonArray,
	isJsonBoolean,
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
} from "./json.js";

export class PatternParseError extends TypeError {
	constructor(message: string) {
		super(message);
		this.name = "PatternParseError";
	}
}

const KIND: ReadonlyMap<string, PatternKind> = new Map([
	["concept", PatternKind.CONCEPT],
	["starter", PatternKind.STARTER],
	["guidance", PatternKind.GUIDANCE],
	["transform", PatternKind.TRANSFORM],
]);

const MATURITY: ReadonlyMap<string, PatternMaturity> = new Map([
	["stable", PatternMaturity.STABLE],
	["partial", PatternMaturity.PARTIAL],
	["experimental", PatternMaturity.EXPERIMENTAL],
]);

const RENDER: ReadonlyMap<string, RenderingKind> = new Map([
	["snippet", RenderingKind.SNIPPET],
	["file", RenderingKind.FILE],
	["project", RenderingKind.PROJECT],
	["markdown", RenderingKind.MARKDOWN],
	["vscode", RenderingKind.VSCODE_SNIPPET],
	["vscode_snippet", RenderingKind.VSCODE_SNIPPET],
	["effects", RenderingKind.STRUCTURAL_EFFECTS],
	["structural_effects", RenderingKind.STRUCTURAL_EFFECTS],
]);

const PARAM: ReadonlyMap<string, ParameterKind> = new Map([
	["typescript_identifier", ParameterKind.TYPESCRIPT_IDENTIFIER],
	["typescript_string", ParameterKind.TYPESCRIPT_STRING],
	["json_string", ParameterKind.JSON_STRING],
	["package_name", ParameterKind.PACKAGE_NAME],
	["relative_path", ParameterKind.RELATIVE_PATH],
	["profile_id", ParameterKind.PROFILE_ID],
	["resource_name", ParameterKind.RESOURCE_NAME],
	["integer", ParameterKind.INTEGER],
	["boolean", ParameterKind.BOOLEAN],
	["literal_choice", ParameterKind.LITERAL_CHOICE],
]);

const EFFECT: ReadonlyMap<string, EffectKind> = new Map([
	["ensure_import", EffectKind.ENSURE_IMPORT],
	["declare_resource", EffectKind.DECLARE_RESOURCE],
	["declare_connector", EffectKind.DECLARE_CONNECTOR],
	["add_dependency", EffectKind.ADD_DEPENDENCY],
	["add_allowance", EffectKind.ADD_ALLOWANCE],
	["add_annotation", EffectKind.ADD_ANNOTATION],
	["add_return_property", EffectKind.ADD_RETURN_PROPERTY],
	["create_file", EffectKind.CREATE_FILE],
	["create_project_file", EffectKind.CREATE_PROJECT_FILE],
	["emit_guidance", EffectKind.EMIT_GUIDANCE],
]);

export type PatternInput = JsonValue | undefined;

const EMPTY_RECORD: JsonObject = Object.freeze({});

function record(raw: PatternInput, message: string): JsonObject {
	if (isJsonObject(raw)) return raw;
	if (isJsonArray(raw)) return EMPTY_RECORD;
	throw new PatternParseError(message);
}

function str(value: PatternInput, field: string): string {
	if (!isJsonString(value) || value.trim() === "") {
		throw new PatternParseError(`${field} must be a non-empty string`);
	}
	return value;
}

function optStr(value: PatternInput): string {
	return isJsonString(value) ? value : "";
}

function num(value: PatternInput, field: string): number {
	if (!isJsonNumber(value) || !Number.isFinite(value) || value <= 0) {
		throw new PatternParseError(`${field} must be a positive number`);
	}
	return value;
}

function lookup<T>(
	table: ReadonlyMap<string, T>,
	value: PatternInput,
	field: string,
): T {
	const found = table.get(isJsonString(value) ? value : "");
	if (found === undefined) {
		throw new PatternParseError(
			`${field} has unknown value ${JSON.stringify(value)}`,
		);
	}
	return found;
}

function strings(value: PatternInput): string[] {
	if (value === undefined) return [];
	if (!isJsonArray(value)) {
		throw new PatternParseError("expected a string array");
	}
	return value.map((item) => {
		if (!isJsonString(item)) {
			throw new PatternParseError("expected a string array");
		}
		return item;
	});
}

function csv(value: PatternInput): string[] {
	if (value === undefined || value === "") return [];
	if (isJsonString(value)) {
		return value
			.split(",")
			.map((item) => item.trim())
			.filter(Boolean);
	}
	return strings(value)
		.flatMap((item) => item.split(","))
		.map((item) => item.trim())
		.filter(Boolean);
}

function items(value: PatternInput): readonly JsonValue[] {
	return isJsonArray(value) ? value : [];
}

function parseParameter(raw: JsonValue): PatternParameter {
	const rec = record(raw, "parameter must be an object");
	return create(PatternParameterSchema, {
		name: str(rec.name, "parameter.name"),
		kind: lookup(PARAM, rec.kind, "parameter.kind"),
		required: rec.required === true,
		defaultWire: optStr(rec.default),
		choices: strings(rec.choices),
		description: optStr(rec.description),
		constraint: optStr(rec.constraint),
		affectsPath: rec.affectsPath === true,
		displayInReceipt: rec.displayInReceipt !== false,
	});
}

function parseRendering(
	raw: JsonValue,
	patternId: string,
	version: number,
): PatternRendering {
	const rec = record(raw, "rendering must be an object");
	return create(PatternRenderingSchema, {
		patternId,
		patternVersion: version,
		renderingId: str(rec.id, "rendering.id"),
		kind: lookup(RENDER, rec.kind, "rendering.kind"),
		language: optStr(rec.language),
		targetContext: optStr(rec.context),
		sourcePath: str(rec.path, "rendering.path"),
		writePolicy: WritePolicy.STDOUT_ONLY,
		outputFiles: strings(rec.outputFiles),
		requiredParameters: strings(rec.requiredParameters),
		contentDigest: "",
		effectIds: strings(rec.effectIds),
		isDefault: rec.default === true,
	});
}

function parseEffect(raw: JsonValue): StructuralEffect {
	const rec = record(raw, "effect must be an object");
	const payload = rec.payload;
	return create(StructuralEffectSchema, {
		id: str(rec.id, "effect.id"),
		kind: lookup(EFFECT, rec.kind, "effect.kind"),
		target: optStr(rec.target),
		payload: isJsonString(payload) ? payload : JSON.stringify(payload ?? {}),
	});
}

function parseProvenance(raw: JsonValue): PatternProvenance {
	const rec = record(raw, "provenance must be an object");
	return create(PatternProvenanceSchema, {
		sourcePath: str(rec.path, "provenance.path"),
		sourceCommit: optStr(rec.commit),
		sourceSymbol: optStr(rec.symbol),
		rationale: optStr(rec.rationale),
	});
}

const manifestFields = new Set(
	PatternManifestSchema.fields.map((field) => field.jsonName),
);

export function parsePatternManifest(input: PatternInput): PatternManifest {
	const rec = record(input, "manifest must be an object");
	for (const field of Object.keys(rec)) {
		if (!manifestFields.has(field))
			throw new PatternParseError(`unknown manifest field: ${field}`);
	}
	const id = str(rec.id, "id");
	const version = num(rec.version, "version");
	const renderings = items(rec.renderings).map((item) =>
		parseRendering(item, id, version),
	);
	if (renderings.length === 0) {
		throw new PatternParseError(`${id} must declare at least one rendering`);
	}
	const provenance = items(rec.provenance).map(parseProvenance);
	if (provenance.length === 0) {
		throw new PatternParseError(`${id} must declare provenance`);
	}
	const features = items(rec.features).map((item) => {
		const feat = record(item, "feature must be an object");
		return {
			id: str(feat.id, "feature.id"),
			weight: num(feat.weight, "feature.weight"),
		};
	});
	return create(PatternManifestSchema, {
		id,
		version,
		kind: lookup(KIND, rec.kind, "kind"),
		maturity: lookup(MATURITY, rec.maturity, "maturity"),
		title: str(rec.title, "title"),
		intent: str(rec.intent, "intent"),
		description: optStr(rec.description),
		aliases: strings(rec.aliases),
		apiSymbols: strings(rec.apiSymbols),
		features,
		contexts: strings(rec.contexts),
		languages: strings(rec.languages),
		outputKinds: renderings.map((item) => item.kind),
		parameters: items(rec.parameters).map(parseParameter),
		provides: strings(rec.provides),
		requires: strings(rec.requires),
		conflicts: strings(rec.conflicts),
		effects: items(rec.effects).map(parseEffect),
		renderings,
		packageConstraints: strings(rec.packageConstraints),
		provenance,
		limitations: strings(rec.limitations),
		validations: [],
		contentDigest: "",
	});
}

function topKOf(value: PatternInput): number {
	if (isJsonNumber(value)) return value;
	if (isJsonString(value)) return Number(value);
	return 8;
}

export function parsePatternQuery(input: PatternInput): PatternSearchRequest {
	if (isJsonString(input)) {
		return create(PatternSearchRequestSchema, {
			query: input,
			maxResults: 8,
			autoSelect: true,
		});
	}
	const rec = record(input, "query must be a string or object");
	const topK = topKOf(rec.topK ?? rec.maxResults);
	const kinds = csv(rec.kind ?? rec.kinds);
	const maturities = csv(rec.maturity ?? rec.maturities);
	return create(PatternSearchRequestSchema, {
		query: optStr(rec.query),
		exactId: optStr(rec.id ?? rec.exactId),
		maxResults: Number.isFinite(topK) && topK > 0 ? topK : 8,
		allowDense: rec.allowDense === true,
		autoSelect: rec.autoSelect === true,
		allowComposition: rec.compose === true,
		languageFilter: optStr(rec.language),
		contextFilter: optStr(rec.context),
		kindFilter: kinds.map((item) => lookup(KIND, item, "kind")),
		maturityFilter: maturities.map((item) =>
			lookup(MATURITY, item, "maturity"),
		),
	});
}

export type ParsedRenderRequest = {
	readonly patternId: string;
	readonly renderingId: string;
	readonly params: Readonly<Record<string, string>>;
};

export type ParsedCompositionRequest = {
	readonly query: string;
	readonly params: Readonly<Record<string, string>>;
};

export type ParsedApplicationRequest = {
	readonly patternId: string;
	readonly isolationRoot: string;
	readonly targetPath: string;
	readonly isolationRunId: string;
	readonly params: Readonly<Record<string, string>>;
};

export type PatternParams = Readonly<Record<string, string>>;

function recordParams(value: PatternInput): PatternParams {
	if (value === undefined) return {};
	if (!isJsonObject(value)) {
		throw new PatternParseError("params must be an object");
	}
	const out = new Map<string, string>();
	for (const [key, item] of Object.entries(value)) {
		if (!isJsonString(item) && !isJsonNumber(item) && !isJsonBoolean(item)) {
			throw new PatternParseError(`param ${key} must be a scalar`);
		}
		out.set(key, String(item));
	}
	return Object.fromEntries(out);
}

export function parseRenderRequest(input: PatternInput): ParsedRenderRequest {
	const rec = record(input, "render request must be an object");
	return Object.freeze({
		patternId: str(rec.patternId ?? rec.id, "patternId"),
		renderingId: optStr(rec.renderingId),
		params: recordParams(rec.params),
	});
}

export function parseCompositionRequest(
	input: PatternInput,
): ParsedCompositionRequest {
	const rec = record(input, "composition request must be an object");
	return Object.freeze({
		query: str(rec.query, "query"),
		params: recordParams(rec.params),
	});
}

export function parseApplicationRequest(
	input: PatternInput,
): ParsedApplicationRequest {
	const rec = record(input, "application request must be an object");
	return Object.freeze({
		patternId: str(rec.patternId ?? rec.id, "patternId"),
		isolationRoot: str(rec.isolationRoot, "isolationRoot"),
		targetPath: str(rec.targetPath, "targetPath"),
		isolationRunId: str(rec.isolationRunId, "isolationRunId"),
		params: recordParams(rec.params),
	});
}

export function canonicalJson<T>(value: T): string {
	return `${JSON.stringify(value, (_, item: JsonValue) => {
		if (isJsonObject(item)) {
			return Object.fromEntries(
				Object.entries(item).sort(([a], [b]) => a.localeCompare(b)),
			);
		}
		return item;
	})}\n`;
}
