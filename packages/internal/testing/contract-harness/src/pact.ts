import type { Dirent } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import {
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonValue,
	parseJsonText,
} from "./json.js";

const HTTP_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
const PARTICIPANT_NAME = /^[A-Z][A-Za-z0-9]*$/;

// domain-view: readonly parse target validated against PARTICIPANT_NAME; data-models/contract-harness.proto PactParticipant is its wire form.
export interface PactParticipant {
	readonly name: string;
}

// domain-view: readonly parse target narrowed to the HTTP method union; data-models/contract-harness.proto PactRequest is its wire form.
export interface PactRequest {
	readonly method: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";
	readonly path: string;
	readonly headers?: Readonly<Record<string, string>>;
	readonly body?: unknown;
}

// domain-view: readonly parse target; data-models/contract-harness.proto PactResponse is its wire form.
export interface PactResponse {
	readonly status: number;
	readonly headers?: Readonly<Record<string, string>>;
	readonly body?: unknown;
}

// domain-view: readonly parse target; data-models/contract-harness.proto PactInteraction is its wire form.
export interface PactInteraction {
	readonly description: string;
	readonly request: PactRequest;
	readonly response: PactResponse;
}

// domain-view: readonly parse-produced aggregate pinned to pact spec 3.0.0; data-models/contract-harness.proto PactDocument is its wire form.
export interface PactDocument {
	readonly consumer: PactParticipant;
	readonly provider: PactParticipant;
	readonly interactions: readonly PactInteraction[];
	readonly metadata: {
		readonly pactSpecification: { readonly version: "3.0.0" };
	};
}

export class PactParseError extends Error {
	readonly issues: readonly string[];

	constructor(issues: readonly string[], source?: string) {
		const prefix = source
			? `Invalid pact document (${source})`
			: "Invalid pact document";
		super(`${prefix}: ${issues.join("; ")}`);
		this.name = "PactParseError";
		this.issues = issues;
	}
}

export function parsePactDocument<T>(input: T, source?: string): PactDocument {
	const issues: string[] = [];

	if (!isJsonObject(input)) {
		throw new PactParseError(["document must be an object"], source);
	}

	const consumer = parseParticipant(input.consumer, "consumer", issues);
	const provider = parseParticipant(input.provider, "provider", issues);
	const interactions = parseInteractions(input.interactions, issues);
	parseMetadata(input.metadata, issues);

	if (issues.length > 0 || !consumer || !provider || !interactions) {
		throw new PactParseError(
			issues.length > 0 ? issues : ["document is missing a required section"],
			source,
		);
	}

	return {
		consumer,
		provider,
		interactions,
		metadata: { pactSpecification: { version: "3.0.0" } },
	};
}

export async function loadPactDirectory(
	dir: string,
): Promise<readonly PactDocument[]> {
	const entries = await readdir(dir, { withFileTypes: true });
	const pactFiles = entries
		.filter(
			(entry: Dirent) => entry.isFile() && entry.name.endsWith(".pact.json"),
		)
		.map((entry: Dirent) => entry.name)
		.sort();

	return Promise.all(
		pactFiles.map(async (fileName: string) => {
			const filePath = path.join(dir, fileName);
			const raw = parseJsonText(await readFile(filePath, "utf8"));
			return parsePactDocument(raw, filePath);
		}),
	);
}

function isHttpMethod(value: string): value is PactRequest["method"] {
	return HTTP_METHODS.has(value);
}

function parseParticipant(
	value: JsonValue | undefined,
	label: string,
	issues: string[],
): PactParticipant | undefined {
	if (!isJsonObject(value)) {
		issues.push(`${label} must be an object`);
		return undefined;
	}

	const name = value.name;
	if (!isJsonString(name)) {
		issues.push(`${label}.name must be a string`);
		return undefined;
	}

	if (!PARTICIPANT_NAME.test(name)) {
		issues.push(`${label}.name must match ${PARTICIPANT_NAME}`);
	}

	return { name };
}

function parseInteractions(
	value: JsonValue | undefined,
	issues: string[],
): readonly PactInteraction[] | undefined {
	if (!Array.isArray(value)) {
		issues.push("interactions must be an array");
		return undefined;
	}

	if (value.length === 0) {
		issues.push("interactions must be non-empty");
		return [];
	}

	return value.map((interaction, index) =>
		parseInteraction(interaction, index, issues),
	);
}

function parseInteraction(
	value: JsonValue,
	index: number,
	issues: string[],
): PactInteraction {
	const prefix = `interactions[${index}]`;

	if (!isJsonObject(value)) {
		issues.push(`${prefix} must be an object`);
		return {
			description: "",
			request: { method: "GET", path: "/" },
			response: { status: 200 },
		};
	}

	const description = value.description;
	if (!isJsonString(description) || description.length === 0) {
		issues.push(`${prefix}.description must be a non-empty string`);
	}

	const request = parseRequest(value.request, `${prefix}.request`, issues);
	const response = parseResponse(value.response, `${prefix}.response`, issues);

	return {
		description: isJsonString(description) ? description : "",
		request: request ?? { method: "GET", path: "/" },
		response: response ?? { status: 200 },
	};
}

function parseRequest(
	value: JsonValue | undefined,
	prefix: string,
	issues: string[],
): PactRequest | undefined {
	if (!isJsonObject(value)) {
		issues.push(`${prefix} must be an object`);
		return undefined;
	}

	const method = value.method;
	const knownMethod =
		isJsonString(method) && isHttpMethod(method) ? method : undefined;
	if (knownMethod === undefined) {
		issues.push(
			`${prefix}.method must be one of GET, HEAD, POST, PUT, PATCH, DELETE`,
		);
	}

	const requestPath = value.path;
	if (!isJsonString(requestPath) || !requestPath.startsWith("/")) {
		issues.push(`${prefix}.path must start with /`);
	}

	const headers = parseStringMap(value.headers, `${prefix}.headers`, issues);

	const request: PactRequest = {
		method: knownMethod ?? "GET",
		path: isJsonString(requestPath) ? requestPath : "/",
	};

	const withHeaders = headers ? { ...request, headers } : request;
	if (value.body !== undefined) {
		return { ...withHeaders, body: value.body };
	}

	return withHeaders;
}

function parseResponse(
	value: JsonValue | undefined,
	prefix: string,
	issues: string[],
): PactResponse | undefined {
	if (!isJsonObject(value)) {
		issues.push(`${prefix} must be an object`);
		return undefined;
	}

	const status = value.status;
	if (
		!isJsonNumber(status) ||
		!Number.isInteger(status) ||
		status < 100 ||
		status > 599
	) {
		issues.push(`${prefix}.status must be an integer between 100 and 599`);
	}

	const headers = parseStringMap(value.headers, `${prefix}.headers`, issues);

	const response: PactResponse = {
		status: isJsonNumber(status) ? status : 200,
	};

	const withHeaders = headers ? { ...response, headers } : response;
	if (value.body !== undefined) {
		return { ...withHeaders, body: value.body };
	}

	return withHeaders;
}

function parseMetadata(value: JsonValue | undefined, issues: string[]): void {
	if (!isJsonObject(value)) {
		issues.push("metadata must be an object");
		return;
	}

	const pactSpecification = value.pactSpecification;
	if (!isJsonObject(pactSpecification) && !Array.isArray(pactSpecification)) {
		issues.push("metadata.pactSpecification must be an object");
		return;
	}

	const version = isJsonObject(pactSpecification)
		? pactSpecification.version
		: undefined;
	if (version !== "3.0.0") {
		issues.push('metadata.pactSpecification.version must be "3.0.0"');
	}
}

function parseStringMap(
	value: JsonValue | undefined,
	prefix: string,
	issues: string[],
): Readonly<Record<string, string>> | undefined {
	if (value === undefined) {
		return undefined;
	}

	if (!isJsonObject(value)) {
		issues.push(`${prefix} must be an object`);
		return undefined;
	}

	const result: Record<string, string> = {};
	for (const [key, entry] of Object.entries(value)) {
		if (!isJsonString(entry)) {
			issues.push(`${prefix}.${key} must be a string`);
			continue;
		}
		result[key] = entry;
	}

	return result;
}
