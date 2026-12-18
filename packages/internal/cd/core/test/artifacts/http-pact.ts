import type { JsonValue } from "@bufbuild/protobuf";
import type {
	HttpTransport,
	TransportRequest,
	TransportResponse,
} from "@hobo/core";
import { isJsonString } from "../../src/artifacts/json.js";
export type HttpInteraction = Readonly<{
	description: string;
	request: Readonly<{
		method: string;
		path: string;
		query?: Readonly<Record<string, readonly string[]>>;
		headers?: Readonly<Record<string, string>>;
		body?: Readonly<{ content: JsonValue }>;
		matchingRules?: Readonly<{
			header?: Readonly<
				Record<
					string,
					Readonly<{ matchers: readonly Readonly<{ regex?: string }>[] }>
				>
			>;
		}>;
	}>;
	response: Readonly<{
		status: number;
		headers?: Readonly<Record<string, string>>;
		body?: Readonly<{ content: JsonValue }>;
	}>;
}>;

function headerRule(
	interaction: HttpInteraction,
	name: string,
): RegExp | undefined {
	for (const [path, rule] of Object.entries(
		interaction.request.matchingRules?.header ?? {},
	)) {
		const key = path.replace(/^\$\.header\.?/, "").replace(/^\['|'\]$/g, "");
		const regex = rule.matchers[0]?.regex;
		if (key.toLowerCase() === name.toLowerCase() && regex !== undefined)
			return new RegExp(regex);
	}
	return undefined;
}

function text(content: JsonValue | undefined): string {
	if (content === undefined) return "";
	return isJsonString(content) ? content : JSON.stringify(content);
}

function mismatch(
	interaction: HttpInteraction,
	request: TransportRequest,
): string | undefined {
	const url = new URL(request.url);
	const expected = interaction.request;
	if (request.method !== expected.method) return "method";
	if (url.pathname !== expected.path) return "path";
	const query = expected.query ?? {};
	const names = new Set(url.searchParams.keys());
	if (names.size !== Object.keys(query).length) return "query keys";
	for (const [name, values] of Object.entries(query))
		if (
			JSON.stringify(url.searchParams.getAll(name)) !== JSON.stringify(values)
		)
			return `query ${name}`;
	const sent = Object.fromEntries(
		Object.entries(request.headers).map(([name, value]) => [
			name.toLowerCase(),
			value,
		]),
	);
	for (const [name, value] of Object.entries(expected.headers ?? {})) {
		const actual = sent[name.toLowerCase()];
		const rule = headerRule(interaction, name);
		if (actual === undefined || (rule ? !rule.test(actual) : actual !== value))
			return `header ${name}`;
	}
	if (
		expected.body !== undefined &&
		(request.body ?? "") !== text(expected.body.content)
	)
		return "body";
	return undefined;
}

function respond(interaction: HttpInteraction): TransportResponse {
	return {
		status: interaction.response.status,
		headers: { ...interaction.response.headers },
		body: text(interaction.response.body?.content),
	};
}

export function pactTransport(
	interactions: readonly HttpInteraction[],
	descriptions: readonly string[],
) {
	const pool = descriptions.map((description) => {
		const found = interactions.find((item) => item.description === description);
		if (found === undefined)
			throw new Error(`Pact interaction missing: ${description}`);
		return found;
	});
	const used: string[] = [];
	const failures: string[] = [];
	const hosts: string[] = [];
	const http: HttpTransport = async (request) => {
		hosts.push(new URL(request.url).host);
		const reasons = pool.map(
			(interaction) => [interaction, mismatch(interaction, request)] as const,
		);
		const hit = reasons.find(([, reason]) => reason === undefined)?.[0];
		if (hit === undefined) {
			failures.push(
				`${request.method} ${request.url}: ${reasons.map(([interaction, reason]) => `${interaction.description} (${reason})`).join("; ")}`,
			);
			return { status: 599, headers: {}, body: "" };
		}
		used.push(hit.description);
		return respond(hit);
	};
	return { http, used, failures, hosts };
}
