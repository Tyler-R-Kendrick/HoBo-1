import { describe, expect, it, vi } from "vitest";
import { handleLive } from "./index.js";
import { custody } from "./receipt.js";

const origin = "https://examples.test";
const secret = crypto.randomUUID() + crypto.randomUUID();
const record = {
	copy: {
		kind: "hello",
		provider: "netlify",
		expiresAt: new Date(Date.now() + 600000).toISOString(),
		verified: true,
		id: "greeting",
		url: "https://demo.netlify.app/",
	},
	claim: "https://app.netlify.com/drop/demo#drop_token=private",
	token: "private-relay",
} as const;
function request(
	path: string,
	body: Record<string, string | boolean>,
	receipts: string[] = [],
	from = origin,
) {
	return new Request(origin + "/api/live/" + path, {
		method: "POST",
		headers: {
			Origin: from,
			"X-HoBo-Example": "1",
			"Content-Type": "application/json",
			"oai-authenticated-user-id": "visitor",
		},
		body: JSON.stringify({ body, receipts }),
	});
}
describe("hosted deployment receipts", () => {
	it("restores a claim only for the same visitor and origin", async () => {
		const vault = await custody(secret, origin + "|visitor");
		const ticket = await vault.seal(record);
		expect(ticket).not.toContain("private");
		const list = await handleLive(request("list", {}, [ticket]), secret);
		const text = await list.text();
		expect(text).toContain("greeting");
		expect(text).not.toContain("private");
		const response = await handleLive(
			request("claim", { id: record.copy.id }, [ticket]),
			secret,
		);
		expect(await response.json()).toEqual({ data: { url: record.claim } });
		expect(response.headers.get("cache-control")).toBe("no-store");
		for (const scope of [origin + "|other", "https://other.test|visitor"]) {
			expect(await (await custody(secret, scope)).open(ticket)).toBeUndefined();
		}
		expect(await vault.open("!!" + ticket.slice(2))).toBeUndefined();
	});
	it("rejects expired copies and altered provider links", async () => {
		const vault = await custody(secret, origin + "|visitor");
		for (const copy of [
			{ ...record.copy, expiresAt: new Date(0).toISOString() },
			{ ...record.copy, url: "https://other.test/" },
		]) {
			expect(
				await vault.open(await vault.seal({ ...record, copy })),
			).toBeUndefined();
		}
	});
	it("rejects cross-site writes, incompatible hosts and missing approval before forwarding", async () => {
		const send = vi.fn(async () => new Response());
		const start = { kind: "hello", provider: "cloudflare", consent: true };
		for (const r of [
			request("challenge", start, [], "https://other.test"),
			request("challenge", { ...start, consent: false }),
			request("deploy", { ...start, kind: "workerd", provider: "netlify" }),
			request("deploy", start),
			request("deploy", { ...start, provider: "netlify", consent: false }),
			request("claim", { id: "greeting" }, ["wrong"]),
			request("local-model", {}),
		]) {
			expect((await handleLive(r, secret, send)).ok).toBe(false);
		}
		expect(send).not.toHaveBeenCalled();
	});
});
