import {
	type JsonObject,
	type JsonValue,
	parseJsonValue,
} from "@hobo/core/json";
import { isJsonArray, isJsonObject, isJsonString } from "@hobo/core/json-value";

// public-contract: the IacProgram schema version this provider emits.
export const IAC_PROGRAM_API_VERSION = "hobo.iac-program/v1";
// public-contract: the IacProgram kind discriminator.
export const IAC_PROGRAM_KIND = "iac-program";
// public-contract: the primary IaC lane realized programs target.
export const IAC_PROVIDER = "pulumi";
// public-contract: the provider token stamped on emitted resources/stacks.
export const DIGITALOCEAN_IAC_PROVIDER = "digitalocean";

// domain-view: structural mirror of the iac-pulumi resource DTO; the generated
export interface IacResource {
	name: string;
	type: string;
	provider: string;
	inputs: JsonObject;
	outputs: string[];
}

// domain-view: structural mirror of the iac-pulumi program DTO validated by
export interface IacProgram {
	apiVersion: typeof IAC_PROGRAM_API_VERSION;
	kind: typeof IAC_PROGRAM_KIND;
	provider: typeof IAC_PROVIDER;
	deploymentId: string;
	stack: string;
	resources: IacResource[];
	stackOutputs: Record<string, string>;
}

const OUTPUT_REF =
	/^\$\{resources\.([A-Za-z0-9_-]+)\.outputs\.([A-Za-z0-9_-]+)\}$/;

export function assertLocalIacProgram(program: IacProgram): IacProgram {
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

	for (const value of collectValues(
		parseJsonValue(JSON.stringify(program.resources)),
	)) {
		assertOutputReference(value, names);
	}
	for (const value of Object.values(program.stackOutputs)) {
		assertOutputReference(value, names);
	}

	return program;
}

function assertOutputReference(
	value: JsonValue,
	resources: Map<string, IacResource>,
): void {
	if (!isJsonString(value) || !value.startsWith("${resources.")) {
		return;
	}
	const match = OUTPUT_REF.exec(value);
	if (!match) {
		throw new Error(`invalid output reference ${value}`);
	}
	const resourceName = match[1];
	const outputName = match[2];
	if (resourceName === undefined || outputName === undefined) {
		throw new Error(`invalid output reference ${value}`);
	}
	const resource = resources.get(resourceName);
	if (resource === undefined || !resource.outputs.includes(outputName)) {
		throw new Error(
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
