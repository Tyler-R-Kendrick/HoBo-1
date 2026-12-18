/**
 * Status-to-code mapping and credential redaction.
 *
 * Two pure surfaces, both of which fail quietly if they regress.
 *
 * `redactProviderText` is the only thing standing between CLI output and a log
 * line. CLI output is exactly where credentials appear — a tool echoes back the
 * command it was handed — and it is also full of control characters, which can
 * forge a log record if they survive into a structured log.
 *
 * `providerErrorForStatus` decides what a caller is told when the API refuses.
 * The distinctions it draws are deliberate rather than cosmetic:
 *
 *   - **404 means expiry, not "not found."** An unclaimed anonymous project is
 *     removed an hour after deploy, so the generic answer would send someone
 *     hunting for a bug instead of reading the clock.
 *   - **5xx splits on method.** A failed GET can be retried; a failed mutation
 *     may or may not have applied, and calling that retryable is how a deploy
 *     happens twice.
 *   - **401/403 is evidence, not noise.** After a claim, losing access with the
 *     anonymous credential is how HoBo knows the credential no longer controls
 *     the site.
 */
import { describe, expect, it } from "vitest";

import {
	isNetlifyProviderError,
	NetlifyProviderError,
	type ProviderStatusContext,
	providerErrorForStatus,
	redactProviderText,
} from "../src/provider-errors.js";

const context = (
	overrides: Partial<ProviderStatusContext> = {},
): ProviderStatusContext => ({
	method: "GET",
	operation: "getSite",
	...overrides,
});

describe("redactProviderText", () => {
	it("leaves ordinary text alone", () => {
		expect(redactProviderText("deploy complete")).toBe("deploy complete");
	});

	it("redacts a bearer token", () => {
		const out = redactProviderText("used Bearer abc123secret to auth");
		expect(out).not.toContain("abc123secret");
		expect(out).toContain("[redacted]");
	});

	it("redacts a private key block entirely", () => {
		const out = redactProviderText(
			"-----BEGIN RSA PRIVATE KEY-----\nMIIsecret\n-----END RSA PRIVATE KEY-----",
		);
		expect(out).not.toContain("MIIsecret");
	});

	it("flattens control characters, which can otherwise forge a log record", () => {
		const out = redactProviderText(
			`line${String.fromCharCode(0)}one${String.fromCharCode(27)}line two`,
		);
		for (const ch of out) {
			const code = ch.charCodeAt(0);
			expect(code > 31 && code !== 127).toBe(true);
		}
	});

	it("collapses the runs of whitespace flattening leaves behind", () => {
		expect(
			redactProviderText(
				`a${String.fromCharCode(0)}${String.fromCharCode(1)}${String.fromCharCode(2)}b`,
			),
		).toBe("a b");
	});

	it("trims rather than leaving leading and trailing space", () => {
		expect(redactProviderText("  padded  ")).toBe("padded");
	});

	it("truncates past the limit with an ellipsis", () => {
		const out = redactProviderText("x".repeat(400));
		expect(out).toHaveLength(257);
		expect(out.endsWith("…")).toBe(true);
	});

	it("respects a caller-supplied limit", () => {
		expect(redactProviderText("x".repeat(50), 10)).toHaveLength(11);
	});

	it("does not truncate text exactly at the limit", () => {
		expect(redactProviderText("x".repeat(10), 10)).toHaveLength(10);
	});

	it("returns empty for empty input", () => {
		expect(redactProviderText("")).toBe("");
	});
});

describe("providerErrorForStatus", () => {
	it("maps 429 to a retryable rate-limit error", () => {
		const error = providerErrorForStatus(429, context());
		expect(error.code).toBe("PROVIDER_RATE_LIMITED");
		expect(error.retryable).toBe(true);
	});

	it("carries a retry-after when the API supplied one", () => {
		expect(
			providerErrorForStatus(429, context({ retryAfterMs: 5_000 }))
				.retryAfterMs,
		).toBe(5_000);
	});

	it("omits retry-after rather than inventing one", () => {
		// A fabricated backoff is worse than none: it looks authoritative.
		expect(providerErrorForStatus(429, context()).retryAfterMs).toBeUndefined();
	});

	it.each([401, 403])("maps %d to an auth failure", (status) => {
		const error = providerErrorForStatus(status, context());
		expect(error.code).toBe("PROVIDER_AUTH_FAILED");
	});

	it("does not mark an auth failure retryable", () => {
		// Retrying a 403 with the same credential is a loop.
		expect(providerErrorForStatus(403, context()).retryable).toBe(false);
	});

	it("maps 404 to claim expiry rather than a generic not-found", () => {
		const error = providerErrorForStatus(404, context());
		expect(error.code).toBe("CLAIM_EXPIRED");
	});

	it("explains the one-hour rule in the 404 message", () => {
		// Without this, someone reads "404" and goes looking for a bug.
		expect(providerErrorForStatus(404, context()).message).toMatch(/one hour/u);
	});

	it("maps a failed GET to a retryable contract error", () => {
		const error = providerErrorForStatus(500, context({ method: "GET" }));
		expect(error.code).toBe("PROVIDER_CONTRACT_CHANGED");
		expect(error.retryable).toBe(true);
	});

	it.each(["POST", "PUT", "DELETE"] as const)(
		"maps a failed %s to an ambiguous outcome, not a retry",
		(method) => {
			// The load-bearing split. A mutation that may have applied must not be
			// retried automatically — that is how a deploy happens twice.
			const error = providerErrorForStatus(503, context({ method }));
			expect(error.code).toBe("PROVIDER_OPERATION_AMBIGUOUS");
			expect(error.retryable).toBe(false);
		},
	);

	it("says plainly that the mutation may or may not have applied", () => {
		expect(
			providerErrorForStatus(500, context({ method: "POST" })).message,
		).toMatch(/may or may not have applied/u);
	});

	it("maps an unexpected status to a contract change", () => {
		const error = providerErrorForStatus(418, context());
		expect(error.code).toBe("PROVIDER_CONTRACT_CHANGED");
		expect(error.message).toMatch(/unexpected 418/u);
	});

	it("records the status, method and operation in the detail", () => {
		const error = providerErrorForStatus(
			500,
			context({ method: "POST", operation: "createSite" }),
		);
		expect(error.detail).toMatchObject({
			status: 500,
			method: "POST",
			operation: "createSite",
		});
	});

	it("includes a response body in the detail", () => {
		expect(
			providerErrorForStatus(500, context({ body: "upstream exploded" }))
				.detail,
		).toMatchObject({ body: "upstream exploded" });
	});

	it("redacts a credential in the response body", () => {
		// The body is attacker-adjacent text going straight into a receipt.
		const error = providerErrorForStatus(
			500,
			context({ body: "Bearer leakedtoken123" }),
		);
		expect(JSON.stringify(error.detail)).not.toContain("leakedtoken123");
	});

	it("omits the body key entirely when there is none", () => {
		expect(providerErrorForStatus(500, context()).detail).not.toHaveProperty(
			"body",
		);
	});

	it("omits a body that redacts to nothing", () => {
		expect(
			providerErrorForStatus(500, context({ body: "   " })).detail,
		).not.toHaveProperty("body");
	});
});

describe("NetlifyProviderError", () => {
	it("redacts its own message on construction", () => {
		// Redaction at the boundary, not at the log call — a caller that logs
		// `error.message` directly must still be safe.
		const error = new NetlifyProviderError(
			"PROVIDER_AUTH_FAILED",
			"failed with Bearer secrettoken99",
		);
		expect(error.message).not.toContain("secrettoken99");
	});

	it("defaults to not retryable", () => {
		expect(
			new NetlifyProviderError("PROVIDER_AUTH_FAILED", "x").retryable,
		).toBe(false);
	});

	it("freezes its detail so a receipt cannot be edited after the fact", () => {
		const error = new NetlifyProviderError("PROVIDER_AUTH_FAILED", "x", {
			detail: { status: 401 },
		});
		expect(Object.isFrozen(error.detail)).toBe(true);
	});

	it("defaults detail to an empty object rather than undefined", () => {
		expect(
			new NetlifyProviderError("PROVIDER_AUTH_FAILED", "x").detail,
		).toEqual({});
	});

	it("keeps a cause when given one", () => {
		const cause = new Error("socket hang up");
		expect(
			new NetlifyProviderError("PROVIDER_AUTH_FAILED", "x", { cause }).cause,
		).toBe(cause);
	});

	it("projects to receipt-safe JSON", () => {
		const error = new NetlifyProviderError(
			"PROVIDER_RATE_LIMITED",
			"slow down",
			{
				retryable: true,
				retryAfterMs: 1_000,
				detail: { status: 429 },
			},
		);
		expect(error.toJSON()).toEqual({
			name: "NetlifyProviderError",
			code: "PROVIDER_RATE_LIMITED",
			message: "slow down",
			retryable: true,
			retryAfterMs: 1_000,
			detail: { status: 429 },
		});
	});

	it("omits retryAfterMs from JSON when there is none", () => {
		expect(
			new NetlifyProviderError("PROVIDER_AUTH_FAILED", "x").toJSON(),
		).not.toHaveProperty("retryAfterMs");
	});

	it("survives JSON.stringify without leaking a credential", () => {
		const error = new NetlifyProviderError(
			"PROVIDER_AUTH_FAILED",
			"Bearer leakme",
		);
		expect(JSON.stringify(error)).not.toContain("leakme");
	});
});

describe("isNetlifyProviderError", () => {
	it("recognises its own errors", () => {
		expect(
			isNetlifyProviderError(new NetlifyProviderError("CLAIM_EXPIRED", "x")),
		).toBe(true);
	});

	it("rejects a plain Error", () => {
		expect(isNetlifyProviderError(new Error("x"))).toBe(false);
	});

	it.each([null, undefined, "string", 42, {}])("rejects %s", (value) => {
		expect(isNetlifyProviderError(value)).toBe(false);
	});
});
