import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	asBoolean,
	asList,
	asNumber,
	asObject,
	asText,
	type JsonObject,
	type JsonValue,
	parseJson,
} from "../ci/attestation.mts";
import {
	assertModelCheckExited,
	type ModelCheckOptions,
	runBoundedModelCheck,
} from "./model-check.mts";

export const SPECS_MANIFEST_PATH = "specs/specs.json";

export interface TlaTextEdit {
	readonly find: string;
	readonly replace: string;
	readonly afterMarker?: string;
}

export interface TlaViolationMutationCase {
	readonly label: string;
	readonly invariant: string;
	readonly expectPass?: false;
	readonly edits: readonly TlaTextEdit[];
	readonly cfgEdits?: readonly TlaTextEdit[];
	readonly cfgOverride?: string;
	readonly cfgAppend?: string;
}

export interface TlaPassMutationCase {
	readonly label: string;
	readonly expectPass: true;
	readonly edits: readonly TlaTextEdit[];
	readonly cfgEdits?: readonly TlaTextEdit[];
	readonly cfgOverride?: string;
	readonly cfgAppend?: string;
}

export type TlaMutationCase = TlaViolationMutationCase | TlaPassMutationCase;

export interface TlaSpecEntry {
	readonly id: string;
	readonly module: string;
	readonly tla: string;
	readonly cfg: string;
	readonly baseLabel?: string;
	readonly mutations: readonly TlaMutationCase[];
	readonly witnesses: readonly string[];
}

export interface TlaSpecsManifest {
	readonly version: 2;
	readonly specs: readonly TlaSpecEntry[];
}

export interface TlaMaterializedCase {
	readonly label: string;
	readonly tla: string;
	readonly cfg: string;
}

function replaceOnce(
	text: string,
	before: string,
	after: string,
	context: string,
): string {
	const parts = text.split(before);
	if (parts.length !== 2) {
		throw new Error(`${context}: mutation target did not match uniquely`);
	}
	return `${parts[0] ?? ""}${after}${parts[1] ?? ""}`;
}

export function applyTextEdit(
	text: string,
	edit: TlaTextEdit,
	context: string,
): string {
	if (edit.afterMarker === undefined) {
		return replaceOnce(text, edit.find, edit.replace, context);
	}
	const sections = text.split(edit.afterMarker);
	if (sections.length !== 2) {
		throw new Error(`${context}: afterMarker did not match uniquely`);
	}
	const updatedTail = replaceOnce(
		sections[1] ?? "",
		edit.find,
		edit.replace,
		context,
	);
	return `${sections[0] ?? ""}${edit.afterMarker}${updatedTail}`;
}

export function materializeMutation(
	origTla: string,
	origCfg: string,
	moduleName: string,
	mutation: TlaMutationCase,
): TlaMaterializedCase {
	let tla = origTla;
	for (const edit of mutation.edits) {
		tla = applyTextEdit(tla, edit, `${mutation.label} (tla)`);
	}
	let cfg = mutation.cfgOverride ?? origCfg;
	for (const edit of mutation.cfgEdits ?? []) {
		cfg = applyTextEdit(cfg, edit, `${mutation.label} (cfg)`);
	}
	if (mutation.cfgAppend !== undefined) {
		cfg = `${cfg}\n${mutation.cfgAppend}\n`;
	}
	return {
		label: mutation.label,
		tla: tla.replaceAll(moduleName, mutation.label),
		cfg,
	};
}

export function materializeWitness(
	origTla: string,
	origCfg: string,
	moduleName: string,
	witness: string,
): TlaMaterializedCase {
	const label = `Witness${witness}`;
	return {
		label,
		tla: origTla.replaceAll(moduleName, label),
		cfg: `${origCfg}\nINVARIANT ${witness}\n`,
	};
}

function requireText(obj: JsonObject, key: string, context: string): string {
	const text = asText(obj[key]);
	if (text === undefined || text.length === 0) {
		throw new Error(`${context}: missing non-empty string field "${key}"`);
	}
	return text;
}

function optionalText(
	obj: JsonObject,
	key: string,
	context: string,
): string | undefined {
	const value = obj[key];
	if (value === undefined) return undefined;
	const text = asText(value);
	if (text === undefined) {
		throw new Error(`${context}: field "${key}" must be a string`);
	}
	return text;
}

function requireObject(
	value: JsonValue | undefined,
	context: string,
): JsonObject {
	const obj = asObject(value);
	if (obj === undefined) {
		throw new Error(`${context}: expected JSON object`);
	}
	return obj;
}

function requireList(
	value: JsonValue | undefined,
	context: string,
): readonly JsonValue[] {
	const list = asList(value);
	if (list === undefined) {
		throw new Error(`${context}: expected JSON array`);
	}
	return list;
}

function parseEdit(value: JsonValue, context: string): TlaTextEdit {
	const obj = requireObject(value, context);
	const find = asText(obj.find);
	const replace = asText(obj.replace);
	if (find === undefined || find.length === 0) {
		throw new Error(`${context}: edit "find" must be a non-empty string`);
	}
	if (replace === undefined) {
		throw new Error(`${context}: edit "replace" must be a string`);
	}
	const afterMarker = optionalText(obj, "afterMarker", context);
	return afterMarker === undefined
		? { find, replace }
		: { find, replace, afterMarker };
}

function optionalNonEmptyText(
	obj: JsonObject,
	key: string,
	context: string,
): string | undefined {
	const text = optionalText(obj, key, context);
	if (text !== undefined && text.length === 0) {
		throw new Error(`${context}: field "${key}" must be a non-empty string`);
	}
	return text;
}

interface MutablePassMutation {
	readonly label: string;
	readonly expectPass: true;
	readonly edits: readonly TlaTextEdit[];
	cfgEdits?: readonly TlaTextEdit[];
	cfgOverride?: string;
	cfgAppend?: string;
}

interface MutableViolationMutation {
	readonly label: string;
	readonly invariant: string;
	readonly edits: readonly TlaTextEdit[];
	cfgEdits?: readonly TlaTextEdit[];
	cfgOverride?: string;
	cfgAppend?: string;
}

function parseMutation(value: JsonValue, context: string): TlaMutationCase {
	const obj = requireObject(value, context);
	const label = requireText(obj, "label", context);
	const rawEdits = requireList(obj.edits, `${context}.edits`);
	const edits = rawEdits.map((entry, index) =>
		parseEdit(entry, `${context}.edits[${index}]`),
	);
	const rawExpectPass = obj.expectPass;
	let expectPass = false;
	if (rawExpectPass !== undefined) {
		const parsedExpectPass = asBoolean(rawExpectPass);
		if (parsedExpectPass === undefined) {
			throw new Error(`${context}: field "expectPass" must be a boolean`);
		}
		expectPass = parsedExpectPass;
	}
	const rawCfgEdits = obj.cfgEdits;
	const cfgEdits =
		rawCfgEdits === undefined
			? undefined
			: requireList(rawCfgEdits, `${context}.cfgEdits`).map((entry, index) =>
					parseEdit(entry, `${context}.cfgEdits[${index}]`),
				);
	const cfgOverride = optionalNonEmptyText(obj, "cfgOverride", context);
	const cfgAppend = optionalNonEmptyText(obj, "cfgAppend", context);
	if (expectPass) {
		if (obj.invariant !== undefined) {
			throw new Error(
				`${context}: "expectPass: true" mutation cannot specify "invariant"`,
			);
		}
		const draft: MutablePassMutation = { label, expectPass: true, edits };
		if (cfgEdits !== undefined) draft.cfgEdits = cfgEdits;
		if (cfgOverride !== undefined) draft.cfgOverride = cfgOverride;
		if (cfgAppend !== undefined) draft.cfgAppend = cfgAppend;
		return draft;
	}
	const invariant = requireText(obj, "invariant", context);
	const draft: MutableViolationMutation = { label, invariant, edits };
	if (cfgEdits !== undefined) draft.cfgEdits = cfgEdits;
	if (cfgOverride !== undefined) draft.cfgOverride = cfgOverride;
	if (cfgAppend !== undefined) draft.cfgAppend = cfgAppend;
	return draft;
}

function parseSpecEntry(value: JsonValue, index: number): TlaSpecEntry {
	const context = `specs[${index}]`;
	const obj = requireObject(value, context);
	const id = requireText(obj, "id", context);
	const module = requireText(obj, "module", context);
	const tla = requireText(obj, "tla", context);
	const cfg = requireText(obj, "cfg", context);
	const baseLabel = optionalText(obj, "baseLabel", context);
	const mutations = requireList(obj.mutations, `${context}.mutations`).map(
		(entry, mIndex) => parseMutation(entry, `${context}.mutations[${mIndex}]`),
	);
	const witnesses = requireList(obj.witnesses, `${context}.witnesses`).map(
		(entry, wIndex) => {
			const name = asText(entry);
			if (name === undefined || name.length === 0) {
				throw new Error(
					`${context}.witnesses[${wIndex}]: witness name must be a non-empty string`,
				);
			}
			return name;
		},
	);
	return baseLabel === undefined
		? { id, module, tla, cfg, mutations, witnesses }
		: { id, module, tla, cfg, baseLabel, mutations, witnesses };
}

export function parseSpecsManifest(raw: string): TlaSpecsManifest {
	const root = requireObject(parseJson(raw), "specs manifest");
	const version = asNumber(root.version);
	if (version !== 2) {
		throw new Error("specs manifest version must be 2");
	}
	const specs = requireList(root.specs, "specs").map(parseSpecEntry);
	return { version: 2, specs };
}

export function loadSpecsManifest(repoRoot: string): TlaSpecsManifest {
	const raw = readFileSync(join(repoRoot, SPECS_MANIFEST_PATH), "utf8");
	return parseSpecsManifest(raw);
}

function runModelCase(
	scratch: string,
	materialized: TlaMaterializedCase,
	expectedViolation?: string,
	options: Pick<ModelCheckOptions, "timeoutMs" | "checkers"> = {},
): void {
	const base = join(scratch, materialized.label);
	writeFileSync(`${base}.tla`, materialized.tla);
	writeFileSync(`${base}.cfg`, materialized.cfg);
	const result = runBoundedModelCheck(
		[
			"-workers",
			"1",
			"-metadir",
			`${base}-states`,
			"-config",
			`${base}.cfg`,
			`${base}.tla`,
		],
		scratch,
		options,
	);
	assertModelCheckExited(result);
	const output = `${result.stdout}\n${result.stderr}`;
	if (expectedViolation === undefined) {
		if (result.status !== 0 || !output.includes("No error has been found")) {
			throw new Error(`${materialized.label} failed:\n${output}`);
		}
		const states = output.match(
			/\d+ states generated, \d+ distinct states found/u,
		);
		process.stdout.write(
			`${materialized.label}: ${states?.[0] ?? "checked"}\n`,
		);
		return;
	}
	if (
		result.status === 0 ||
		(!output.includes(`Invariant ${expectedViolation} is violated`) &&
			!output.includes(
				`The invariant of ${expectedViolation} is equal to FALSE`,
			))
	) {
		throw new Error(
			`${materialized.label} did not violate ${expectedViolation}:\n${output}`,
		);
	}
	process.stdout.write(
		`${materialized.label}: ${expectedViolation} counterexample found\n`,
	);
}

export function runSpecEntry(
	repoRoot: string,
	spec: TlaSpecEntry,
	options: Pick<ModelCheckOptions, "timeoutMs" | "checkers"> = {},
): void {
	const origTla = readFileSync(join(repoRoot, spec.tla), "utf8");
	const origCfg = readFileSync(join(repoRoot, spec.cfg), "utf8");
	const baseLabel = spec.baseLabel ?? spec.module;
	const scratch = mkdtempSync(join(tmpdir(), `hobo-tla-${spec.id}-`));
	try {
		runModelCase(
			scratch,
			{
				label: baseLabel,
				tla: origTla.replaceAll(spec.module, baseLabel),
				cfg: origCfg,
			},
			undefined,
			options,
		);
		for (const mutation of spec.mutations) {
			runModelCase(
				scratch,
				materializeMutation(origTla, origCfg, spec.module, mutation),
				mutation.expectPass === true ? undefined : mutation.invariant,
				options,
			);
		}
		for (const witness of spec.witnesses) {
			runModelCase(
				scratch,
				materializeWitness(origTla, origCfg, spec.module, witness),
				witness,
				options,
			);
		}
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}
