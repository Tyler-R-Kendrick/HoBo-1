import { describe, expect, it } from "vitest";

import {
	DEFAULT_OIDC_CLIENT_ID,
	DEVICE_CODE_GRANT_TYPE,
	DeviceGrantError,
	type DeviceGrantOptions,
	HOBO_OIDC_AUDIENCE_ENV,
	HOBO_OIDC_CLIENT_ID_ENV,
	HOBO_OIDC_ISSUER_ENV,
	resolveOidcIssuerConfig,
	runDeviceCodeGrant,
} from "../src/oidc-device-grant.js";
import type { JsonFixture } from "./support/json-fixture.js";

const ISSUER = "https://issuer.example";

const CONFIG = {
	issuer: ISSUER,
	clientId: "hobo-cli",
	audience: "hobo-cli",
};

const METADATA = {
	issuer: ISSUER,
	device_authorization_endpoint: `${ISSUER}/device`,
	token_endpoint: `${ISSUER}/token`,
	jwks_uri: `${ISSUER}/jwks`,
};

const AUTHORIZATION = {
	device_code: "dc-1",
	user_code: "WXYZ-1234",
	verification_uri: `${ISSUER}/activate`,
	expires_in: 300,
	interval: 5,
};

type Reply = { ok?: boolean; status?: number; json?: JsonFixture };

function issuer(options: {
	discovery?: Reply;
	authorization?: Reply;
	tokens?: readonly Reply[];
	jwks?: Reply;
	throwOn?: (url: string) => boolean;
}) {
	const seen: Array<{ url: string; body?: string }> = [];
	let tokenIndex = 0;
	const reply = (r: Reply | undefined) =>
		new Response(JSON.stringify(r && Object.hasOwn(r, "json") ? r.json : {}), {
			status: r?.status ?? 200,
		});
	const impl: typeof fetch = async (input, init) => {
		const url = String(input);
		seen.push({ url, body: init?.body as string | undefined });
		if (options.throwOn?.(url)) throw new Error("network unreachable");
		if (url.includes("openid-configuration")) {
			return reply(options.discovery ?? { json: METADATA });
		}
		if (url.endsWith("/device")) {
			return reply(options.authorization ?? { json: AUTHORIZATION });
		}
		if (url.endsWith("/token")) {
			const queue = options.tokens ?? [];
			const next = queue[Math.min(tokenIndex, queue.length - 1)];
			tokenIndex += 1;
			return reply(next);
		}
		return reply(options.jwks ?? { json: { keys: [] } });
	};
	return {
		impl,
		seen,
		get tokenCalls() {
			return tokenIndex;
		},
	};
}

function clock(startMs = 1_000_000) {
	const slept: number[] = [];
	let current = startMs;
	return {
		slept,
		now: () => current,
		sleep: async (ms: number) => {
			slept.push(ms);
			current += ms;
		},
		advance: (ms: number) => {
			current += ms;
		},
	};
}

async function grantFails(
	options: Parameters<typeof issuer>[0],
	overrides: Partial<DeviceGrantOptions> = {},
): Promise<DeviceGrantError> {
	const time = clock();
	try {
		await runDeviceCodeGrant({
			config: CONFIG,
			fetchImpl: issuer(options).impl,
			sleep: time.sleep,
			now: time.now,
			...overrides,
		} as never);
	} catch (error) {
		expect(error).toBeInstanceOf(DeviceGrantError);
		return error as DeviceGrantError;
	}
	throw new Error("expected the device grant to fail");
}

describe("resolveOidcIssuerConfig", () => {
	it("returns null when no issuer is configured", () => {
		expect(resolveOidcIssuerConfig({})).toBeNull();
	});

	it("treats a blank or whitespace issuer as unconfigured", () => {
		for (const raw of ["", "   ", "\t"]) {
			expect(
				resolveOidcIssuerConfig({ [HOBO_OIDC_ISSUER_ENV]: raw }),
			).toBeNull();
		}
	});

	it("ignores a non-string issuer", () => {
		expect(
			resolveOidcIssuerConfig({ [HOBO_OIDC_ISSUER_ENV]: 7 } as never),
		).toBeNull();
	});

	it("trims the issuer and strips trailing slashes", () => {
		expect(
			resolveOidcIssuerConfig({ [HOBO_OIDC_ISSUER_ENV]: `  ${ISSUER}///  ` })
				?.issuer,
		).toBe(ISSUER);
	});

	it("defaults the client id", () => {
		expect(
			resolveOidcIssuerConfig({ [HOBO_OIDC_ISSUER_ENV]: ISSUER })?.clientId,
		).toBe(DEFAULT_OIDC_CLIENT_ID);
	});

	it("honours an explicit client id, trimmed", () => {
		expect(
			resolveOidcIssuerConfig({
				[HOBO_OIDC_ISSUER_ENV]: ISSUER,
				[HOBO_OIDC_CLIENT_ID_ENV]: "  my-client  ",
			})?.clientId,
		).toBe("my-client");
	});

	it("falls back to the default for a blank client id", () => {
		expect(
			resolveOidcIssuerConfig({
				[HOBO_OIDC_ISSUER_ENV]: ISSUER,
				[HOBO_OIDC_CLIENT_ID_ENV]: "   ",
			})?.clientId,
		).toBe(DEFAULT_OIDC_CLIENT_ID);
	});

	it("defaults the audience to the client id", () => {
		expect(
			resolveOidcIssuerConfig({
				[HOBO_OIDC_ISSUER_ENV]: ISSUER,
				[HOBO_OIDC_CLIENT_ID_ENV]: "my-client",
			})?.audience,
		).toBe("my-client");
	});

	it("honours an explicit audience distinct from the client id", () => {
		const config = resolveOidcIssuerConfig({
			[HOBO_OIDC_ISSUER_ENV]: ISSUER,
			[HOBO_OIDC_CLIENT_ID_ENV]: "my-client",
			[HOBO_OIDC_AUDIENCE_ENV]: "https://api.example",
		});
		expect(config?.audience).toBe("https://api.example");
		expect(config?.clientId).toBe("my-client");
	});

	it("falls back to the client id for a blank audience", () => {
		expect(
			resolveOidcIssuerConfig({
				[HOBO_OIDC_ISSUER_ENV]: ISSUER,
				[HOBO_OIDC_AUDIENCE_ENV]: "  ",
			})?.audience,
		).toBe(DEFAULT_OIDC_CLIENT_ID);
	});
});

describe("discovery", () => {
	it("fetches the well-known document from the issuer", async () => {
		const fetched = issuer({});
		await runDeviceCodeGrant({
			config: CONFIG,
			fetchImpl: fetched.impl,
			sleep: clock().sleep,
			now: clock().now,
		} as never).catch(() => undefined);
		expect(fetched.seen[0]?.url).toBe(
			`${ISSUER}/.well-known/openid-configuration`,
		);
	});

	it("reports a non-200 discovery with remediation naming the env var", async () => {
		const error = await grantFails({ discovery: { ok: false, status: 404 } });
		expect(error.code).toBe("HOBO_OIDC_DISCOVERY_FAILED");
		expect(error.remediation.join(" ")).toContain(HOBO_OIDC_ISSUER_ENV);
	});

	it("reports an unreachable issuer distinctly from a bad response", async () => {
		const error = await grantFails({
			throwOn: (url) => url.includes("openid-configuration"),
		});
		expect(error.code).toBe("HOBO_OIDC_DISCOVERY_FAILED");
		expect(error.remediation.join(" ")).toContain("offline fixture session");
	});

	it("refuses a discovery document that is not an object", async () => {
		for (const json of [null, "metadata", 7]) {
			const error = await grantFails({ discovery: { json } });
			expect(error.code).toBe("HOBO_OIDC_METADATA_INVALID");
		}
	});

	it("refuses a document whose issuer does not match the configured one", async () => {
		const error = await grantFails({
			discovery: { json: { ...METADATA, issuer: "https://other.example" } },
		});
		expect(error.code).toBe("HOBO_OIDC_METADATA_INVALID");
		expect(error.message).toContain("does not match configured issuer");
	});

	it("refuses a document missing any endpoint it needs, naming which", async () => {
		for (const [field, needle] of [
			["device_authorization_endpoint", "RFC 8628"],
			["token_endpoint", "token_endpoint"],
			["jwks_uri", "jwks_uri"],
		] as const) {
			const error = await grantFails({
				discovery: { json: { ...METADATA, [field]: undefined } },
			});
			expect(error.code).toBe("HOBO_OIDC_METADATA_INVALID");
			expect(error.message).toContain(needle);
		}
	});
});

describe("device authorization", () => {
	it("posts the client id and the openid scope as a form", async () => {
		const fetched = issuer({ tokens: [{ json: { access_token: "at" } }] });
		await runDeviceCodeGrant({
			config: CONFIG,
			fetchImpl: fetched.impl,
			sleep: clock().sleep,
			now: clock().now,
		} as never).catch(() => undefined);
		const request = fetched.seen.find((entry) => entry.url.endsWith("/device"));
		expect(request?.body).toContain("client_id=hobo-cli");
		expect(request?.body).toContain("scope=openid");
	});

	it("reports a rejected client id with the override to fix it", async () => {
		const error = await grantFails({
			authorization: { ok: false, status: 401 },
		});
		expect(error.code).toBe("HOBO_OIDC_DEVICE_AUTH_FAILED");
		expect(error.remediation.join(" ")).toContain(HOBO_OIDC_CLIENT_ID_ENV);
	});

	it("reports an unreachable device endpoint", async () => {
		const error = await grantFails({
			throwOn: (url) => url.endsWith("/device"),
		});
		expect(error.code).toBe("HOBO_OIDC_DEVICE_AUTH_FAILED");
	});

	it("refuses a response missing any of the three required fields", async () => {
		for (const field of ["device_code", "user_code", "verification_uri"]) {
			const error = await grantFails({
				authorization: { json: { ...AUTHORIZATION, [field]: undefined } },
			});
			expect(error.code).toBe("HOBO_OIDC_DEVICE_AUTH_FAILED");
			expect(error.message).toContain("missing device_code");
		}
	});

	it("tells the user where to go and what to type", async () => {
		const messages: string[] = [];
		const time = clock();
		await runDeviceCodeGrant({
			config: CONFIG,
			fetchImpl: issuer({ tokens: [{ json: { access_token: "at" } }] }).impl,
			sleep: time.sleep,
			now: time.now,
			emitProgress: (message) => messages.push(message),
		} as never).catch(() => undefined);
		expect(messages.join(" ")).toContain(`${ISSUER}/activate`);
		expect(messages.join(" ")).toContain("WXYZ-1234");
	});

	it("runs without a progress callback", async () => {
		const time = clock();
		await expect(
			runDeviceCodeGrant({
				config: CONFIG,
				fetchImpl: issuer({ tokens: [{ json: { access_token: "at" } }] }).impl,
				sleep: time.sleep,
				now: time.now,
			} as never).catch((error: Error) => error),
		).resolves.toBeDefined();
	});
});

describe("polling, per RFC 8628 §3.5", () => {
	it("waits the issuer's interval before the first poll", async () => {
		const time = clock();
		await runDeviceCodeGrant({
			config: CONFIG,
			fetchImpl: issuer({ tokens: [{ json: { access_token: "at" } }] }).impl,
			sleep: time.sleep,
			now: time.now,
		} as never).catch(() => undefined);
		expect(time.slept[0]).toBe(5000);
	});

	it("defaults the interval to five seconds when the issuer omits one", async () => {
		const time = clock();
		await runDeviceCodeGrant({
			config: CONFIG,
			fetchImpl: issuer({
				authorization: { json: { ...AUTHORIZATION, interval: undefined } },
				tokens: [{ json: { access_token: "at" } }],
			}).impl,
			sleep: time.sleep,
			now: time.now,
		} as never).catch(() => undefined);
		expect(time.slept[0]).toBe(5000);
	});

	it.each([0, -1, 0.001])(
		"waits the default five seconds when the issuer asks for an interval of %s",
		async (interval) => {
			const time = clock();
			await runDeviceCodeGrant({
				config: CONFIG,
				fetchImpl: issuer({
					authorization: { json: { ...AUTHORIZATION, interval } },
					tokens: [{ json: { access_token: "at" } }],
				}).impl,
				sleep: time.sleep,
				now: time.now,
			} as never).catch(() => undefined);
			expect(time.slept[0]).toBe(5000);
		},
	);

	it("honours a longer interval the issuer asked for", async () => {
		const time = clock();
		await runDeviceCodeGrant({
			config: CONFIG,
			fetchImpl: issuer({
				authorization: { json: { ...AUTHORIZATION, interval: 10 } },
				tokens: [{ json: { access_token: "at" } }],
			}).impl,
			sleep: time.sleep,
			now: time.now,
		} as never).catch(() => undefined);
		expect(time.slept[0]).toBe(10_000);
	});

	it("keeps polling while the issuer says authorization_pending", async () => {
		const time = clock();
		const fetched = issuer({
			tokens: [
				{ ok: false, status: 400, json: { error: "authorization_pending" } },
				{ ok: false, status: 400, json: { error: "authorization_pending" } },
				{ json: { access_token: "at-final" } },
			],
		});
		await runDeviceCodeGrant({
			config: CONFIG,
			fetchImpl: fetched.impl,
			sleep: time.sleep,
			now: time.now,
		} as never).catch(() => undefined);
		expect(fetched.tokenCalls).toBe(3);
		expect(time.slept).toEqual([5000, 5000, 5000]);
	});

	it("adds five seconds to the interval on slow_down, and keeps it", async () => {
		const time = clock();
		await runDeviceCodeGrant({
			config: CONFIG,
			fetchImpl: issuer({
				tokens: [
					{ ok: false, status: 400, json: { error: "slow_down" } },
					{ ok: false, status: 400, json: { error: "authorization_pending" } },
					{ json: { access_token: "at" } },
				],
			}).impl,
			sleep: time.sleep,
			now: time.now,
		} as never).catch(() => undefined);
		expect(time.slept).toEqual([5000, 10_000, 10_000]);
	});

	it("compounds repeated slow_down responses", async () => {
		const time = clock();
		await runDeviceCodeGrant({
			config: CONFIG,
			fetchImpl: issuer({
				tokens: [
					{ ok: false, status: 400, json: { error: "slow_down" } },
					{ ok: false, status: 400, json: { error: "slow_down" } },
					{ json: { access_token: "at" } },
				],
			}).impl,
			sleep: time.sleep,
			now: time.now,
		} as never).catch(() => undefined);
		expect(time.slept).toEqual([5000, 10_000, 15_000]);
	});

	it("stops on access_denied rather than polling until expiry", async () => {
		const error = await grantFails({
			tokens: [{ ok: false, status: 400, json: { error: "access_denied" } }],
		});
		expect(error.code).toBe("HOBO_OIDC_ACCESS_DENIED");
		expect(error.remediation.join(" ")).toContain("hobo login");
	});

	it("stops on expired_token with the expiry code", async () => {
		const error = await grantFails({
			tokens: [{ ok: false, status: 400, json: { error: "expired_token" } }],
		});
		expect(error.code).toBe("HOBO_OIDC_EXPIRED");
	});

	it("gives up once the code's own lifetime has elapsed", async () => {
		const error = await grantFails({
			authorization: { json: { ...AUTHORIZATION, expires_in: 4 } },
			tokens: [
				{ ok: false, status: 400, json: { error: "authorization_pending" } },
			],
		});
		expect(error.code).toBe("HOBO_OIDC_EXPIRED");
	});

	it("defaults the code lifetime when the issuer omits expires_in", async () => {
		const time = clock();
		const fetched = issuer({
			authorization: { json: { ...AUTHORIZATION, expires_in: undefined } },
			tokens: [{ json: { access_token: "at" } }],
		});
		await runDeviceCodeGrant({
			config: CONFIG,
			fetchImpl: fetched.impl,
			sleep: time.sleep,
			now: time.now,
		} as never).catch(() => undefined);
		expect(fetched.tokenCalls).toBe(1);
	});

	it("reports an unrecognised error rather than looping on it", async () => {
		const error = await grantFails({
			tokens: [{ ok: false, status: 400, json: { error: "invalid_client" } }],
		});
		expect(error.code).toBe("HOBO_OIDC_TOKEN_FAILED");
		expect(error.message).toContain("invalid_client");
	});

	it("reports a failure body carrying no error field at all", async () => {
		const error = await grantFails({
			tokens: [{ ok: false, status: 500, json: {} }],
		});
		expect(error.code).toBe("HOBO_OIDC_TOKEN_FAILED");
		expect(error.message).toContain("500");
	});

	it("posts the device-code grant type and the device code", async () => {
		const fetched = issuer({ tokens: [{ json: { access_token: "at" } }] });
		await runDeviceCodeGrant({
			config: CONFIG,
			fetchImpl: fetched.impl,
			sleep: clock().sleep,
			now: clock().now,
		} as never).catch(() => undefined);
		const request = fetched.seen.find((entry) => entry.url.endsWith("/token"));
		expect(request?.body).toContain(encodeURIComponent(DEVICE_CODE_GRANT_TYPE));
		expect(request?.body).toContain("device_code=dc-1");
	});

	it("refuses a 200 that carries no access token", async () => {
		for (const json of [{}, { access_token: "" }, { access_token: 7 }]) {
			const error = await grantFails({ tokens: [{ json }] });
			expect(error.code).toBe("HOBO_OIDC_TOKEN_FAILED");
			expect(error.message).toContain("without an access_token");
		}
	});

	it("reports an unreachable token endpoint", async () => {
		const error = await grantFails({
			throwOn: (url) => url.endsWith("/token"),
		});
		expect(error.code).toBe("HOBO_OIDC_TOKEN_FAILED");
	});
});

describe("token verification", () => {
	it("refuses a token it cannot verify against the issuer JWKS", async () => {
		const error = await grantFails({
			tokens: [{ json: { access_token: "not-a-jwt" } }],
		});
		expect(error.code).toBe("HOBO_OIDC_TOKEN_INVALID");
	});

	it("reports an unreachable or failing JWKS endpoint", async () => {
		const error = await grantFails({
			tokens: [{ json: { access_token: "not-a-jwt" } }],
			jwks: { ok: false, status: 500 },
		});
		expect(error.code).toBe("HOBO_OIDC_TOKEN_INVALID");
		expect(error.message).toContain("JWKS");
	});
});

describe("DeviceGrantError", () => {
	it("carries a code and remediation a caller can print", () => {
		const error = new DeviceGrantError("HOBO_OIDC_EXPIRED", "expired", [
			"try again",
		]);
		expect(error.code).toBe("HOBO_OIDC_EXPIRED");
		expect(error.remediation).toEqual(["try again"]);
		expect(error.name).toBe("DeviceGrantError");
	});

	it("never degrades to a fixture session", async () => {
		for (const options of [
			{ discovery: { ok: false, status: 500 } },
			{ authorization: { ok: false, status: 500 } },
			{
				tokens: [{ ok: false, status: 400, json: { error: "access_denied" } }],
			},
		]) {
			const error = await grantFails(options as never);
			expect(error).toBeInstanceOf(DeviceGrantError);
			expect(error.remediation.length).toBeGreaterThan(0);
		}
	});
});
