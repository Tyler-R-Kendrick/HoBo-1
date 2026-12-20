import {
	BROKER_DISCOVERY_SCHEMA,
	type BrokerDiscoveryClient,
	type BrokerDiscoveryDocument,
} from "../../src/broker-discovery.js";
import { createRemoteBrokerClient } from "../../src/broker-remote-client.js";
import type { PresentedCredential } from "../../src/credential-presenter.js";
import type { JsonObject, JsonValue } from "../../src/json.js";

export const BROKER = "https://broker.example";

export const DISCOVERY: BrokerDiscoveryDocument = {
	schemaVersion: BROKER_DISCOVERY_SCHEMA,
	brokerId: "broker-1",
	issuer: BROKER,
	authMethods: ["svid"],
	supportsAnonymous: true,
	anonymousSessionEndpoint: "/v1/anonymous-session",
	placeEndpoint: "/v1/place",
	claimEndpoint: "/v1/claim",
};

export const CREDENTIAL: PresentedCredential = {
	scheme: "bearer-session",
	principal: { id: "user-1", kind: "user" },
	tenant: "acme",
	accessToken: "tok-1",
	audience: BROKER,
	expiresAt: "2026-01-01T00:00:00.000Z",
};

export function discoveryFor(document: BrokerDiscoveryDocument = DISCOVERY) {
	let calls = 0;
	const client: BrokerDiscoveryClient = {
		async discover() {
			calls += 1;
			return document;
		},
	};
	return {
		client,
		get calls() {
			return calls;
		},
	};
}

export interface ScriptedAnswer {
	readonly status?: number;
	readonly json?: JsonValue | undefined;
	readonly jsonThrows?: boolean;
}

export class ScriptedResponse extends Response {
	readonly #answer: ScriptedAnswer;

	constructor(answer: ScriptedAnswer) {
		super(null, { status: answer.status ?? 200 });
		this.#answer = answer;
	}

	override async json(): Promise<JsonValue | undefined> {
		if (this.#answer.jsonThrows) throw new SyntaxError("not json");
		return Object.hasOwn(this.#answer, "json") ? this.#answer.json : {};
	}
}

export function fetchStub(responses: readonly ScriptedAnswer[]) {
	const seen: Array<{ url: string; init: RequestInit }> = [];
	let index = 0;
	const impl: typeof fetch = async (url, init = {}) => {
		seen.push({ url: String(url), init });
		const next = responses[Math.min(index, responses.length - 1)];
		index += 1;
		return new ScriptedResponse(next ?? {});
	};
	return { impl, seen };
}

export function without(payload: JsonObject, field: string): JsonObject {
	return Object.fromEntries(
		Object.entries(payload).filter(([key]) => key !== field),
	);
}

export function withField(
	payload: JsonObject,
	field: string,
	value: JsonValue | undefined,
): JsonObject {
	return value === undefined
		? without(payload, field)
		: { ...payload, [field]: value };
}

export function sentHeader(
	init: RequestInit | undefined,
	name: string,
): boolean {
	return new Headers(init?.headers).has(name);
}

export const SESSION_PAYLOAD = {
	ephemeralPrincipal: { id: "anon-1", kind: "user" },
	accessToken: "at-1",
	claimToken: "ct-1",
	claimUrl: "https://broker.example/claim/ct-1",
	primaryUrl: "https://app.example",
	expiresAt: "2026-01-01T00:00:00.000Z",
	deploymentId: "dep-1",
};

export const PLACE_PAYLOAD = {
	deploymentId: "dep-1",
	primaryUrl: "https://app.example",
	brokerId: "broker-1",
};

export const CLAIM_PAYLOAD = {
	deploymentId: "dep-1",
	owner: { id: "user-1", kind: "user" },
	primaryUrl: "https://app.example",
};

export function client(
	responses: readonly ScriptedAnswer[] = [],
	document: BrokerDiscoveryDocument = DISCOVERY,
) {
	const discovery = discoveryFor(document);
	const fetched = fetchStub(responses);
	return {
		client: createRemoteBrokerClient({
			brokerUri: BROKER,
			discovery: discovery.client,
			fetchImpl: fetched.impl,
		}),
		discovery,
		seen: fetched.seen,
	};
}
