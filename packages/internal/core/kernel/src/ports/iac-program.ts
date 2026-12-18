import {
	cloneAsJson,
	isJsonArray,
	isJsonObject,
	isJsonString,
	type JsonValue,
} from "../json.js";
import {
	IAC_PROGRAM_API_VERSION,
	IAC_PROGRAM_KIND,
	type IacProgramDocument,
	type IacResource,
} from "./cloud-provider.js";

export { IAC_PROGRAM_API_VERSION, IAC_PROGRAM_KIND, type IacResource };
export const IAC_PROVIDER = "pulumi";

export interface IacProgram extends IacProgramDocument {
	provider: typeof IAC_PROVIDER;
}

const OUTPUT_REF =
	/^\$\{resources\.([A-Za-z0-9_-]+)\.outputs\.([A-Za-z0-9_-]+)\}$/;

export function assertLocalIacProgram(program: IacProgram): IacProgram {
	return checkProgram(program, (resources) =>
		collectValues(cloneAsJson(resources)),
	);
}

export function assertInMemoryIacProgram(program: IacProgram): IacProgram {
	return checkProgram(program, collectInMemory);
}

function checkProgram(
	program: IacProgram,
	values: (resources: IacResource[]) => JsonValue[],
): IacProgram {
	if (program.apiVersion !== IAC_PROGRAM_API_VERSION) {
		throw new Error(`IacProgram apiVersion must be ${IAC_PROGRAM_API_VERSION}`);
	}
	if (program.kind !== IAC_PROGRAM_KIND) {
		throw new Error("IacProgram kind must be iac-program");
	}
	if (program.provider !== IAC_PROVIDER) {
		throw new Error("IacProgram provider must be pulumi");
	}
	if (!Array.isArray(program.resources) || program.resources.length === 0) {
		throw new Error("IacProgram must include at least one resource");
	}

	const names = new Map<string, IacResource>();
	for (const resource of program.resources) {
		if (!resource.name) {
			throw new Error("IacProgram resource missing name");
		}
		if (names.has(resource.name)) {
			throw new Error(
				`IacProgram includes duplicate resource ${resource.name}`,
			);
		}
		names.set(resource.name, resource);
	}

	for (const value of values(program.resources)) {
		assertOutputReference(value, names);
	}
	for (const value of Object.values(program.stackOutputs)) {
		assertOutputReference(value, names);
	}

	return program;
}

type OutputReferenceError = (code: string, message: string) => Error;
type ResourceOutputs = ReadonlyMap<string, Pick<IacResource, "outputs">>;
export function validateBackendReferences(
	program: { resources: JsonValue; stackOutputs?: Record<string, JsonValue> },
	resources: ResourceOutputs,
	ProgramError: new (code: string, message: string) => Error,
) {
	const reject: OutputReferenceError = (code, message) =>
		new ProgramError(code, message);
	for (const value of collectValues(program.resources))
		assertOutputReference(value, resources, reject);
	for (const value of Object.values(program.stackOutputs ?? {}))
		assertOutputReference(value, resources, reject);
}
function assertOutputReference(
	value: JsonValue,
	resources: ResourceOutputs,
	reject: OutputReferenceError = (_code, message) => new Error(message),
): void {
	if (!isJsonString(value) || !value.startsWith("${resources.")) {
		return;
	}
	const match = OUTPUT_REF.exec(value);
	if (!match) {
		throw reject(
			"invalid-output-reference",
			`invalid output reference ${value}`,
		);
	}
	const resourceName = match[1];
	const outputName = match[2];
	if (resourceName === undefined || outputName === undefined) {
		throw reject(
			"invalid-output-reference",
			`invalid output reference ${value}`,
		);
	}
	const resource = resources.get(resourceName);
	if (
		resource === undefined ||
		!(resource.outputs ?? []).includes(outputName)
	) {
		throw reject(
			"unresolved-output-reference",
			`unresolved output reference resources.${resourceName}.outputs.${outputName}`,
		);
	}
}

function collectValues(value: JsonValue): JsonValue[] {
	if (isJsonArray(value)) {
		return value.flatMap((entry) => collectValues(entry));
	}
	if (isJsonObject(value)) {
		return Object.values(value).flatMap((child) =>
			collectValues(child ?? null),
		);
	}
	return [value];
}

function collectInMemory<T>(value: T): JsonValue[] {
	if (Array.isArray(value))
		return value.flatMap((entry) => collectInMemory(entry));
	if (!value || !isJsonObject(value)) return [cloneAsJson(value)];
	return Object.values(value).flatMap((child) => collectInMemory(child));
}

export type { BackendFixture } from "./iac-backend.js";
export {
	backendConformance,
	deepFreeze as freezeBackendRecord,
	outputsToBindings,
	stableJson as stableBackendJson,
} from "./iac-backend.js";
