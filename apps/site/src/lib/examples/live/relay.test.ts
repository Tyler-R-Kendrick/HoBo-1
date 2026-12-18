import { describe, expect, it } from "vitest";
import { authorize } from "./policy.js";
import { todoPage } from "./todo.js";
import { digest, relay } from "./worker.js";

describe("example relay", () => {
	it("enforces consent before provisioning and blocks unapproved providers", () => {
		expect(() => authorize("todo", "cloudflare", false)).toThrow();
		expect(() => authorize("gateway", "netlify", true)).toThrow();
		expect(() => authorize("sandbox", "cloudflare", true)).not.toThrow();
	});
	it("serves a new copy of the actual app and no claims", async () => {
		const page = todoPage(crypto.randomUUID());
		expect(page).toContain("localStorage");
		expect(page).not.toContain("claimUrl");
	});
	it("checks the private token on a deployed relay before reading credentials", async () => {
		const token = crypto.randomUUID();
		const run = relay("gateway", "build-tag", await digest(token));
		const post = (path: string, auth: string) =>
			run.fetch(
				new Request("https://example.org/" + path, {
					method: "POST",
					headers: { authorization: "Bearer " + auth },
					body: "{}",
				}),
			);
		expect((await post("run", "other")).status).toBe(401);
		expect((await post("health", "")).status).toBe(401);
		expect(await (await post("health", token)).json()).toMatchObject({
			id: "build-tag",
			kind: "gateway",
		});
		expect((await post("run", token)).ok).toBe(false);
		expect((await post("sandbox", token)).status).toBe(404);
	});
});
