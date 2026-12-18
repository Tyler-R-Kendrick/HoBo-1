import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
	bitwardenAudience,
	parseBitwardenBinding,
} from "../src/bitwarden-binding.js";
import {
	createRelayRuntimeConfigLoader,
	relayConfigSourceFromEnv,
} from "../src/relay-runtime-config.js";
import { relayEntries } from "./stateless-harness.js";

const env = { VERCEL_ENV: "production", VERCEL_PROJECT_ID: "prj_123" };
const input = {
	kind: "bitwarden-oidc",
	endpoint: "https://reader.example.com",
	vercelTeamSlug: "example",
	vercelTeamId: "team_123",
	vercelProjectId: "prj_123",
	vercelProjectName: "hobo-ci",
	environment: "production",
} as const;
const bundled = () => parseBitwardenBinding(JSON.stringify(input));
const entries = relayEntries(Date.now(), randomBytes(32).toString("base64url"));

describe("Bitwarden workload configuration", () => {
	it.each([
		"http://bad.example",
		"https://user:pass@reader.example",
		"https://reader.example/#fragment",
		"https://reader.example?query",
		"https://127.0.0.1",
		"https://reader.internal",
		"https://reader.example:8800",
		"https://reader.example/path",
	])("rejects an unsafe origin %s", (endpoint) => {
		expect(() =>
			parseBitwardenBinding(JSON.stringify({ ...input, endpoint })),
		).toThrow("Invalid");
	});
	it("forbids credential fields in the bundled coordinates", () => {
		expect(() =>
			parseBitwardenBinding(
				JSON.stringify({ ...input, token: "must-stay-private" }),
			),
		).toThrow("Invalid Bitwarden workload binding");
	});
	it("selects an audience-bound read with no setup writer, redirect or stale fallback", async () => {
		let allowed = true;
		const mint = vi.fn(async () => "opaque");
		const source = relayConfigSourceFromEnv(env, {
			bundled,
			workloadJwt: mint,
			fetch: async (url, init) => {
				expect(String(url)).toBe(bitwardenAudience(input));
				expect(init?.redirect).toBe("error");
				expect(init?.cache).toBe("no-store");
				expect(new Headers(init?.headers).get("authorization")).toBe(
					"Bearer opaque",
				);
				return allowed
					? Response.json({ entries })
					: new Response("private", { status: 403 });
			},
		});
		expect(source.kind).toBe("bitwarden-oidc");
		expect(source.binding).toBeUndefined();
		const loader = createRelayRuntimeConfigLoader({ source });
		const [first, second] = await Promise.all([loader.load(), loader.load()]);
		expect(first).toBe(second);
		expect(mint).toHaveBeenCalledTimes(1);
		expect(mint).toHaveBeenCalledWith(
			expect.objectContaining({
				audience: bitwardenAudience(input),
				skipCache: true,
				jti: expect.any(String),
			}),
		);
		allowed = false;
		await expect(loader.load()).rejects.toMatchObject({ denied: true });
		expect(mint).toHaveBeenCalledTimes(2);
		expect(mint.mock.calls[0]).not.toEqual(mint.mock.calls[1]);
	});
	it("refuses cross-environment, project and conflicting bindings before token minting", () => {
		for (const settings of [
			{ ...env, VERCEL_ENV: "preview" },
			{ ...env, VERCEL_PROJECT_ID: "prj_other" },
			{ ...env, HOBO_CI_CONFIG_SERVICE: "infisical" },
		]) {
			expect(() => relayConfigSourceFromEnv(settings, { bundled })).toThrow();
		}
	});
	it("redacts upstream failures and rejects unrelated entries and oversized responses", async () => {
		for (const response of [
			Response.json({ entries: { ...entries, OTHER: "private" } }),
			Response.json({ entries: { HOBO_CI_CONFIG_JSON: "x".repeat(600000) } }),
			new Response("private", { status: 500 }),
			new Response("private"),
		]) {
			const source = relayConfigSourceFromEnv(env, {
				bundled,
				workloadJwt: async () => "opaque",
				fetch: async () => response,
			});
			await expect(source.read()).rejects.toThrow(
				/^Bitwarden relay projection unavailable$/u,
			);
		}
	});
});
