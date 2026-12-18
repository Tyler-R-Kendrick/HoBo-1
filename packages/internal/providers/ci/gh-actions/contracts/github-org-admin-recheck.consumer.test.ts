import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { z } from "zod";
import { createGithubInstallationAdminRecheck } from "../src/app-registration-http.js";

const Pact = z.object({
	interactions: z.array(
		z.object({
			request: z.object({ method: z.string(), path: z.string() }),
			response: z.object({ status: z.number(), body: z.json() }),
		}),
	),
});

it("rechecks an organization owner with the App's installation token through the declared membership interaction", async () => {
	const pact = Pact.parse(
		JSON.parse(
			readFileSync(
				new URL("./github-org-admin-recheck.pact.json", import.meta.url),
				"utf8",
			),
		),
	);
	expect(pact.interactions).toHaveLength(1);
	const matched: string[] = [];
	const recheck = createGithubInstallationAdminRecheck({
		github: {
			async appRequest(path) {
				expect(path).toBe("/app/installations/88");
				return Response.json({
					account: { id: 12, login: "test-org", type: "Organization" },
				});
			},
			async request() {
				throw new Error("unmatched App request");
			},
		},
		installationToken: async (installationId) => {
			expect(installationId).toBe(88);
			return "test-installation-token";
		},
		fetch: async (url, init) => {
			const entry =
				pact.interactions[matched.length % pact.interactions.length];
			if (!entry) throw new Error("unmatched membership request");
			expect(new URL(String(url)).pathname).toBe(entry.request.path);
			expect(init?.method ?? "GET").toBe(entry.request.method);
			expect(new Headers(init?.headers).get("authorization")).toBe(
				"Bearer test-installation-token",
			);
			expect(init?.redirect).toBe("error");
			matched.push(entry.request.path);
			return Response.json(entry.response.body, {
				status: entry.response.status,
			});
		},
	});
	expect(await recheck({ id: 7, login: "test-owner" }, 88)).toBe(true);
	expect(await recheck({ id: 8, login: "test-owner" }, 88)).toBe(false);
	expect(matched).toEqual([
		"/orgs/test-org/memberships/test-owner",
		"/orgs/test-org/memberships/test-owner",
	]);
});
