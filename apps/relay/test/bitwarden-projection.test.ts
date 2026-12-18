import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { type JWTPayload, jwtVerify, SignJWT } from "jose";
import { describe, expect, it, vi } from "vitest";
import {
	type BitwardenBinding,
	bitwardenAudience,
} from "../src/bitwarden-binding.js";
import { createBitwardenProjection } from "../src/bitwarden-projection.js";
import {
	createRelayRuntimeConfigLoader,
	relayConfigSourceFromEnv,
} from "../src/relay-runtime-config.js";
import { relayEntries } from "./stateless-harness.js";

const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const binding: BitwardenBinding = {
	kind: "bitwarden-oidc",
	endpoint: "https://owner.example.com",
	vercelTeamId: "team_123",
	vercelTeamSlug: "acme",
	vercelProjectId: "prj_X",
	vercelProjectName: "my-app",
	environment: "production",
};
const deploymentId = "dpl_123";
const issuer = "https://oidc.vercel.com/acme";
const audience = bitwardenAudience(binding);
const entries = relayEntries(Date.now(), randomBytes(32).toString("base64url"));

async function request(claims: JWTPayload = {}, key = keys.privateKey) {
	const now = Math.floor(Date.now() / 1000);
	const token = await new SignJWT({
		iss: issuer,
		aud: audience,
		sub: "owner:acme:project:my-app:environment:production",
		iat: now,
		nbf: now,
		exp: now + 7200,
		jti: randomUUID(),
		owner: "acme",
		owner_id: "team_123",
		project: "my-app",
		project_id: "prj_X",
		environment: "production",
		deployment_id: deploymentId,
		...claims,
	})
		.setProtectedHeader({ alg: "RS256", kid: "test" })
		.sign(key);
	return new Request(audience, {
		headers: { Authorization: `Bearer ${token}` },
	});
}

function fixture() {
	const read = vi.fn(
		async (): Promise<Record<string, string>> => ({
			...entries,
			BWS_ACCESS_TOKEN: "omitted",
			VERCEL_TOKEN: "omitted",
		}),
	);
	const controller = new AbortController();
	const handle = createBitwardenProjection({
		binding,
		deploymentId,
		read,
		verify: async (token, options) => {
			const {
				issuer,
				audience,
				algorithms,
				subject,
				requiredClaims,
				maxTokenAge,
			} = options;
			return jwtVerify(token, keys.publicKey, {
				issuer,
				audience,
				algorithms,
				subject,
				requiredClaims,
				maxTokenAge,
			});
		},
		signal: controller.signal,
	});
	return { handle, read, controller };
}

describe("Bitwarden projection", () => {
	it("checks the signed workload, projects runtime keys only and reads afresh", async () => {
		const { handle, read } = fixture();
		const reply = await handle(await request());
		expect(reply.status).toBe(200);
		expect(reply.headers.get("cache-control")).toContain("no-store");
		expect(await reply.json()).toEqual({ entries });
		read.mockRejectedValueOnce(new Error("sensitive"));
		const failed = await handle(await request());
		expect(failed.status).toBe(503);
		expect(await failed.text()).toBe("");
		read.mockResolvedValueOnce({ HOBO_CI_PUBLIC_URL: "invalid" });
		expect((await handle(await request())).status).toBe(503);
		expect(read).toHaveBeenCalledTimes(3);
	});

	it.each([
		{ iss: "https://oidc.vercel.com" },
		{ aud: "https://vercel.com/acme" },
		{ aud: [audience] },
		{ sub: "other" },
		{ project: "other" },
		{ project_id: "prj_Y" },
		{ owner: "other" },
		{ owner_id: "team_456" },
		{ environment: "preview" },
		{ deployment_id: "dpl_other" },
		{ deployment_id: null },
		{ exp: 1 },
		{ exp: 4102444800 },
		{ nbf: 4102444800 },
		{ iat: 4102444800 },
		{ jti: "" },
	])("refuses a signed claim mismatch %j", async (claims) => {
		const { handle, read } = fixture();
		const reply = await handle(await request(claims));
		expect(reply.status).toBe(403);
		expect(await reply.text()).toBe("");
		expect(read).not.toHaveBeenCalled();
	});

	it("blocks forged signatures, invalid routes and absent grants before vault access", async () => {
		const { handle, read } = fixture();
		expect((await handle(new Request(audience))).status).toBe(401);
		expect((await handle(new Request(`${audience}?key=other`))).status).toBe(
			404,
		);
		expect(
			(await handle(new Request(audience, { method: "POST" }))).status,
		).toBe(404);
		const forged = generateKeyPairSync("rsa", { modulusLength: 2048 });
		expect((await handle(await request({}, forged.privateKey))).status).toBe(
			403,
		);
		expect(read).not.toHaveBeenCalled();
	});
	it("admits only one concurrent use per signed identifier", async () => {
		const { handle, read } = fixture();
		const req = await request();
		const replies = await Promise.all([handle(req), handle(req)]);
		expect(replies.map((r) => r.status).sort()).toEqual([200, 403]);
		expect(read).toHaveBeenCalledTimes(1);
	});
	it("withdraws access during a pending read", async () => {
		const { handle, read, controller } = fixture();
		read.mockImplementationOnce(async () => {
			controller.abort();
			return entries;
		});
		expect((await handle(await request())).status).toBe(503);
		expect((await handle(await request())).status).toBe(503);
		expect(read).toHaveBeenCalledTimes(1);
	});
});

it("reads an authorized deployment through both adapters and stops on revocation", async () => {
	const { handle, controller, read } = fixture();
	const source = relayConfigSourceFromEnv(
		{ VERCEL_ENV: "production", VERCEL_PROJECT_ID: binding.vercelProjectId },
		{
			bundled: () => binding,
			workloadJwt: async ({ audience, jti }) => {
				const signed = await request({ aud: audience, jti });
				return signed.headers.get("authorization")?.slice(7) ?? "";
			},
			fetch: async (url, init) => handle(new Request(url, init)),
		},
	);
	const loader = createRelayRuntimeConfigLoader({ source });
	expect((await loader.load()).HOBO_CI_PUBLIC_URL).toBe(
		entries.HOBO_CI_PUBLIC_URL,
	);
	controller.abort();
	await expect(loader.load()).rejects.toThrow("projection unavailable");
	expect(read).toHaveBeenCalledTimes(1);
});
