import { describe, expect, it } from "vitest";
import pact from "../../contracts/oidc-discovery.pact.json" with {
	type: "json",
};
import { fleetSignInFactories } from "../../src/index.js";
import { nonceOf } from "../../src/signin/oidc.js";

describe("Fleet OIDC discovery Pact", () => {
	for (const interaction of pact.interactions)
		it(interaction.description, async () => {
			const { request, response } = interaction;
			const factory = fleetSignInFactories.get("oidc");
			if (!factory) throw new Error("Missing OIDC sign-in adapter");
			const issuer = response.body.issuer;
			const begin = {
				state: "contract-state",
				codeChallenge: "c".repeat(43),
				redirectUri: "https://authority.example.test/callback",
			};
			const provider = (discoveryIssuer: string) =>
				factory({
					issuer,
					clientId: "fleet-client",
					now: () => 0,
					fetch: async (url, init) => {
						expect(String(url)).toBe(new URL(request.path, issuer).href);
						expect(init?.method).toBe(request.method);
						expect(new Headers(init?.headers).get("accept")).toBe(
							request.headers.accept,
						);
						expect(init?.redirect).toBe("error");
						return Response.json(
							{ ...response.body, issuer: discoveryIssuer },
							{ status: response.status, headers: response.headers },
						);
					},
				});
			const authorization = new URL((await provider(issuer).begin(begin)).url);
			expect(authorization.origin + authorization.pathname).toBe(
				response.body.authorization_endpoint,
			);
			expect(authorization.searchParams.get("state")).toBe(begin.state);
			expect(authorization.searchParams.get("code_challenge")).toBe(
				begin.codeChallenge,
			);
			expect(authorization.searchParams.get("code_challenge_method")).toBe(
				"S256",
			);
			expect(authorization.searchParams.get("nonce")).toBe(
				nonceOf(begin.state),
			);
			await expect(
				provider("https://other-issuer.example.test").begin(begin),
			).rejects.toThrow(/issuer's discovery document/);
		});
});
