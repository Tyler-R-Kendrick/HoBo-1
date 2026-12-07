import { describe, expect, it } from "vitest";

import {
	BROKER_DISCOVERY_SCHEMA,
	type BrokerDiscoveryDocument,
	BrokerDiscoveryError,
	createBrokerDiscoveryClient,
	defaultMockDiscovery,
	parseBrokerDiscoveryDocument,
} from "../src/broker-discovery.js";
import type { JsonFixture, JsonFixtureObject } from "./support/json-fixture.js";

const BROKER = "https://public.example.com";

function doc(overrides: JsonFixtureObject = {}) {
	return {
		schemaVersion: BROKER_DISCOVERY_SCHEMA,
		brokerId: "broker:public.example.com",
		issuer: BROKER,
		authMethods: ["svid", "oidc"],
		claimEndpoint: `${BROKER}/claim`,
		placeEndpoint: `${BROKER}/place`,
		anonymousSessionEndpoint: `${BROKER}/anon`,
		...overrides,
	};
}

function fetchFrom(
	table: Record<
		string,
		{ status?: number; body?: JsonFixture; throws?: string }
	>,
) {
	const tried: string[] = [];
	const impl: typeof fetch = async (input) => {
		const url = String(input);
		tried.push(url);
		const answer = table[url];
		if (!answer) throw new Error("connect ECONNREFUSED");
		if (answer.throws) throw new Error(answer.throws);
		return new Response(JSON.stringify(answer.body ?? null), {
			status: answer.status ?? 200,
		});
	};
	return { impl, tried };
}

describe("document shape", () => {
	it("refuses anything that is not an object", () => {
		for (const raw of [null, "broker", 7, undefined]) {
			expect(() => parseBrokerDiscoveryDocument(raw)).toThrow(
				BrokerDiscoveryError,
			);
		}
	});

	it("refuses a schema version it does not know, naming the one it wants", () => {
		for (const schemaVersion of [
			undefined,
			"hobo.broker-discovery/v2",
			"",
			1,
		]) {
			expect(() =>
				parseBrokerDiscoveryDocument(doc({ schemaVersion })),
			).toThrow(/schemaVersion/);
		}
	});

	it("uses one code for every invalid document", () => {
		try {
			parseBrokerDiscoveryDocument(doc({ brokerId: "" }));
			expect.unreachable();
		} catch (error) {
			expect((error as BrokerDiscoveryError).code).toBe(
				"HOBO_DISCOVERY_INVALID",
			);
			expect((error as Error).name).toBe("BrokerDiscoveryError");
		}
	});
});

describe("required string fields", () => {
	const REQUIRED = [
		"brokerId",
		"issuer",
		"claimEndpoint",
		"placeEndpoint",
		"anonymousSessionEndpoint",
	] as const;

	it("requires each one by name", () => {
		for (const field of REQUIRED) {
			expect(() =>
				parseBrokerDiscoveryDocument(doc({ [field]: undefined })),
			).toThrow(new RegExp(field));
		}
	});

	it("refuses an empty or whitespace-only value", () => {
		for (const field of REQUIRED) {
			for (const value of ["", "   ", "\t\n"]) {
				expect(() =>
					parseBrokerDiscoveryDocument(doc({ [field]: value })),
				).toThrow(new RegExp(field));
			}
		}
	});

	it("refuses a non-string value", () => {
		for (const field of REQUIRED) {
			expect(() => parseBrokerDiscoveryDocument(doc({ [field]: 7 }))).toThrow(
				new RegExp(field),
			);
		}
	});

	it("trims surrounding whitespace rather than carrying it into a URL", () => {
		const parsed = parseBrokerDiscoveryDocument(
			doc({ placeEndpoint: `  ${BROKER}/place\n` }),
		);
		expect(parsed.placeEndpoint).toBe(`${BROKER}/place`);
	});
});

describe("auth methods", () => {
	it("requires a non-empty array", () => {
		for (const authMethods of [undefined, [], "svid", {}]) {
			expect(() => parseBrokerDiscoveryDocument(doc({ authMethods }))).toThrow(
				/authMethods/,
			);
		}
	});

	it("accepts every supported method", () => {
		const methods = ["svid", "oidc", "dpop", "anonymous", "bearer"];
		expect(
			parseBrokerDiscoveryDocument(doc({ authMethods: methods })).authMethods,
		).toEqual(methods);
	});

	it("refuses an unsupported method, naming its index", () => {
		expect(() =>
			parseBrokerDiscoveryDocument(
				doc({ authMethods: ["svid", "mtls", "oidc"] }),
			),
		).toThrow(/authMethods\[1\].*mtls/);
	});

	it("refuses a non-string entry rather than coercing it", () => {
		expect(() =>
			parseBrokerDiscoveryDocument(doc({ authMethods: [null] })),
		).toThrow(/authMethods\[0\]/);
	});
});

describe("supportsAnonymous", () => {
	it("derives true from the method list when the field is absent", () => {
		expect(
			parseBrokerDiscoveryDocument(doc({ authMethods: ["svid", "anonymous"] }))
				.supportsAnonymous,
		).toBe(true);
	});

	it("derives false when the method is not listed and the field is absent", () => {
		expect(
			parseBrokerDiscoveryDocument(doc({ authMethods: ["svid"] }))
				.supportsAnonymous,
		).toBe(false);
	});

	it("respects an explicit false even when the method is listed", () => {
		expect(
			parseBrokerDiscoveryDocument(
				doc({ authMethods: ["anonymous"], supportsAnonymous: false }),
			).supportsAnonymous,
		).toBe(false);
	});

	it("respects an explicit true even when the method is not listed", () => {
		expect(
			parseBrokerDiscoveryDocument(
				doc({ authMethods: ["svid"], supportsAnonymous: true }),
			).supportsAnonymous,
		).toBe(true);
	});

	it("ignores a non-boolean field and falls back to derivation", () => {
		expect(
			parseBrokerDiscoveryDocument(
				doc({ authMethods: ["anonymous"], supportsAnonymous: "false" }),
			).supportsAnonymous,
		).toBe(true);
	});
});

describe("optional fields", () => {
	it("keeps a finite ttl hint and drops anything else", () => {
		expect(
			parseBrokerDiscoveryDocument(doc({ ttlHintSeconds: 900 })).ttlHintSeconds,
		).toBe(900);
		for (const value of [Number.NaN, Number.POSITIVE_INFINITY, "900", null]) {
			expect(
				parseBrokerDiscoveryDocument(doc({ ttlHintSeconds: value }))
					.ttlHintSeconds,
			).toBeUndefined();
		}
	});

	it("keeps only the string entries of restrictions", () => {
		expect(
			parseBrokerDiscoveryDocument(
				doc({ restrictions: ["no-egress", 7, null, "ttl-1h"] }),
			).restrictions,
		).toEqual(["no-egress", "ttl-1h"]);
	});

	it("omits restrictions entirely when the field is not an array", () => {
		for (const restrictions of [undefined, "no-egress", {}]) {
			expect(
				parseBrokerDiscoveryDocument(doc({ restrictions })).restrictions,
			).toBeUndefined();
		}
	});

	it("keeps a string resource metadata url and drops a non-string", () => {
		expect(
			parseBrokerDiscoveryDocument(doc({ resourceMetadataUrl: `${BROKER}/rm` }))
				.resourceMetadataUrl,
		).toBe(`${BROKER}/rm`);
		expect(
			parseBrokerDiscoveryDocument(doc({ resourceMetadataUrl: 7 }))
				.resourceMetadataUrl,
		).toBeUndefined();
	});
});

describe("discovery client", () => {
	it("serves an injected fixed document without any fetch", async () => {
		const { impl, tried } = fetchFrom({});
		const client = createBrokerDiscoveryClient({
			fetchImpl: impl,
			fixed: new Map([[BROKER, defaultMockDiscovery(BROKER)]]),
		});
		const document = await client.discover(BROKER);
		expect(document.issuer).toBe(BROKER);
		expect(tried).toEqual([]);
	});

	it("normalizes trailing slashes before looking anything up", async () => {
		const client = createBrokerDiscoveryClient({
			fixed: new Map([[BROKER, defaultMockDiscovery(BROKER)]]),
		});
		expect((await client.discover(`${BROKER}///`)).issuer).toBe(BROKER);
	});

	it("parses a fixed document rather than trusting it", async () => {
		const client = createBrokerDiscoveryClient({
			fixed: new Map([[BROKER, { schemaVersion: "wrong" }]]),
		});
		await expect(client.discover(BROKER)).rejects.toThrow(/schemaVersion/);
	});

	it("takes the HoBo well-known path first", async () => {
		const { impl, tried } = fetchFrom({
			[`${BROKER}/.well-known/hobo-broker`]: { body: doc() },
		});
		const client = createBrokerDiscoveryClient({ fetchImpl: impl });
		expect((await client.discover(BROKER)).brokerId).toBe(
			"broker:public.example.com",
		);
		expect(tried).toEqual([`${BROKER}/.well-known/hobo-broker`]);
	});

	it("falls through to protected-resource metadata, then /discovery", async () => {
		const { impl, tried } = fetchFrom({
			[`${BROKER}/.well-known/hobo-broker`]: { status: 404 },
			[`${BROKER}/.well-known/oauth-protected-resource`]: { status: 404 },
			[`${BROKER}/discovery`]: { body: doc() },
		});
		const client = createBrokerDiscoveryClient({ fetchImpl: impl });
		expect((await client.discover(BROKER)).issuer).toBe(BROKER);
		expect(tried).toHaveLength(3);
	});

	it("unwraps a document nested under hobo_broker", async () => {
		const { impl } = fetchFrom({
			[`${BROKER}/.well-known/hobo-broker`]: {
				body: { resource: BROKER, hobo_broker: doc() },
			},
		});
		const client = createBrokerDiscoveryClient({ fetchImpl: impl });
		expect((await client.discover(BROKER)).brokerId).toBe(
			"broker:public.example.com",
		);
	});

	it("keeps looking when one path serves a malformed document", async () => {
		const { impl } = fetchFrom({
			[`${BROKER}/.well-known/hobo-broker`]: { body: { nope: true } },
			[`${BROKER}/.well-known/oauth-protected-resource`]: { body: doc() },
		});
		const client = createBrokerDiscoveryClient({ fetchImpl: impl });
		expect((await client.discover(BROKER)).issuer).toBe(BROKER);
	});

	it("reports every attempt when none of the three answers", async () => {
		const { impl } = fetchFrom({
			[`${BROKER}/.well-known/hobo-broker`]: { status: 503 },
			[`${BROKER}/.well-known/oauth-protected-resource`]: {
				throws: "socket hang up",
			},
		});
		const client = createBrokerDiscoveryClient({ fetchImpl: impl });
		try {
			await client.discover(BROKER);
			expect.unreachable();
		} catch (error) {
			expect((error as BrokerDiscoveryError).code).toBe(
				"HOBO_DISCOVERY_UNREACHABLE",
			);
			const message = (error as Error).message;
			expect(message).toContain("HTTP 503");
			expect(message).toContain("socket hang up");
			expect(message).toContain("/discovery");
		}
	});
});

describe("defaultMockDiscovery", () => {
	it("derives a broker id from the host and offers the anonymous lane", async () => {
		const document = defaultMockDiscovery(BROKER);
		expect(document.brokerId).toBe("broker:public.example.com");
		expect(document.supportsAnonymous).toBe(true);
		expect(document.authMethods).toContain("anonymous");
	});

	it("normalizes a trailing slash into the issuer", () => {
		expect(defaultMockDiscovery(`${BROKER}//`).issuer).toBe(BROKER);
	});

	it("accepts overrides and still produces a parseable document", () => {
		const overridden: BrokerDiscoveryDocument = defaultMockDiscovery(BROKER, {
			supportsAnonymous: false,
			authMethods: ["svid"],
		});
		expect(overridden.supportsAnonymous).toBe(false);
		expect(parseBrokerDiscoveryDocument(overridden)).toEqual(overridden);
	});
});
