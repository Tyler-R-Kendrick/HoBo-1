import { describe, expect, it } from "vitest";
import { createInfisicalAdmin, InfisicalError } from "../src/index.js";

const PAGE = 100;

function membership(index: number, name = `other-${index}`) {
	const identityId = `identity-${index}`;
	return {
		identityId,
		roles: [{ role: "member" }],
		identity: { id: identityId, name, projectId: "proj-1" },
	};
}

function membershipServer(memberships: readonly unknown[]) {
	const requested: URL[] = [];
	const send: typeof fetch = async (target) => {
		const url = new URL(String(target));
		requested.push(url);
		const offset = Number(url.searchParams.get("offset") ?? "0");
		const limit = Number(url.searchParams.get("limit") ?? "20");
		return new Response(
			JSON.stringify({
				identityMemberships: memberships.slice(offset, offset + limit),
			}),
			{ status: 200, headers: { "content-type": "application/json" } },
		);
	};
	return { send, requested };
}

function admin(send: typeof fetch) {
	return createInfisicalAdmin({
		siteUrl: "https://infisical.example.com",
		accessToken: "fixture-instance-admin-token",
		fetch: send,
	});
}

describe("findProjectIdentity", () => {
	it("finds a named identity past the first page of memberships", async () => {
		const memberships = [
			...Array.from({ length: PAGE + 5 }, (_, index) => membership(index)),
			membership(PAGE + 5, "hobo-cd"),
		];
		const { send, requested } = membershipServer(memberships);
		expect(
			await admin(send).findProjectIdentity({
				projectId: "proj-1",
				name: "hobo-cd",
			}),
		).toBe(`identity-${PAGE + 5}`);
		expect(requested.map((url) => url.searchParams.get("offset"))).toEqual([
			"0",
			String(PAGE),
		]);
	});

	it("reports no identity only after reading every page", async () => {
		const memberships = Array.from({ length: PAGE }, (_, index) =>
			membership(index),
		);
		const { send, requested } = membershipServer(memberships);
		expect(
			await admin(send).findProjectIdentity({
				projectId: "proj-1",
				name: "hobo-cd",
			}),
		).toBeUndefined();
		expect(requested).toHaveLength(2);
	});

	it("refuses to answer when the membership list never ends", async () => {
		const page = Array.from({ length: PAGE }, (_, index) => membership(index));
		const send: typeof fetch = async () =>
			new Response(JSON.stringify({ identityMemberships: page }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		const lookup = admin(send).findProjectIdentity({
			projectId: "proj-1",
			name: "hobo-cd",
		});
		await expect(lookup).rejects.toBeInstanceOf(InfisicalError);
		await expect(lookup).rejects.toMatchObject({ code: "invalid-response" });
	});
});
