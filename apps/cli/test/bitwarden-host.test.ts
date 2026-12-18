import { expect, it, vi } from "vitest";
import { createBitwardenRelayHost } from "../src/bitwarden-host.js";

import { relayEntries } from "./support/bitwarden-runtime.js";

const config = relayEntries();
const hostFixture = () =>
	createBitwardenRelayHost(
		binding,
		async () =>
			({ deploymentId, signal }) =>
			async (req) =>
				new Response(null, {
					status: signal?.aborted
						? 503
						: req.headers.get("test") === deploymentId
							? 200
							: 403,
				}),
	);
const binding = {
	kind: "bitwarden-oidc",
	endpoint: "https://owner.example.com",
	vercelTeamId: "team_123",
	vercelTeamSlug: "acme",
	vercelProjectId: "prj_X",
	vercelProjectName: "my-app",
	environment: "production",
} as const;
const request = (id: string) =>
	new Request(binding.endpoint, { headers: { test: id } });
const old = "dpl_first";
const next = "dpl_next";
const read = async () => config;
it("only serves authorized receipts, keeps the old target until cutover and closes both", async () => {
	const host = hostFixture();
	const status = async (id: string) => (await host.handle(request(id))).status;
	await expect(host.pin(binding, old, "authorize", read)).rejects.toThrow();
	await expect(
		host.pin(
			{ ...binding, endpoint: "https://other.example.com" },
			old,
			"stage",
			read,
		),
	).rejects.toThrow();
	await host.pin(binding, old, "stage", read);
	expect(await status(old)).toBe(503);
	await expect(host.pin(binding, next, "authorize", read)).rejects.toThrow();
	await host.pin(binding, old, "authorize", read);
	await host.pin(binding, old, "complete", read);
	await host.pin(binding, next, "stage", read);
	expect(await status(old)).toBe(200);
	expect(await status(next)).toBe(403);
	await host.pin(binding, next, "authorize", read);
	expect(await status(old)).toBe(200);
	expect(await status(next)).toBe(200);
	await host.pin(binding, next, "revoke", read);
	expect(await status(old)).toBe(200);
	expect(await status(next)).toBe(403);
	await host.pin(binding, next, "stage", read);
	await host.pin(binding, next, "authorize", read);
	await host.pin(binding, next, "complete", read);
	expect(await status(old)).toBe(403);
	expect(await status(next)).toBe(200);
	host.close();
	expect(await status(next)).toBe(503);
	await expect(host.pin(binding, old, "stage", read)).rejects.toThrow();
});
it("cannot substitute another session on promotion or revive a revoked candidate", async () => {
	const host = hostFixture();
	const original = vi.fn(async () => {
		await host.pin(binding, old, "revoke", read);
		return config;
	});
	await host.pin(binding, old, "stage", original);
	await expect(host.pin(binding, old, "authorize", read)).rejects.toThrow();
	expect(original).toHaveBeenCalledOnce();
	expect((await host.handle(request(old))).status).toBe(503);
});

it("replaces a stranded preview without replacing an authorized candidate", async () => {
	const host = hostFixture();
	await host.pin(binding, old, "stage", read);
	await host.pin(binding, next, "stage", read);
	await expect(host.pin(binding, old, "authorize", read)).rejects.toThrow();
	await host.pin(binding, next, "authorize", read);
	await expect(host.pin(binding, old, "stage", read)).rejects.toThrow();
	host.close();
});

it("persists only matching completed grants and revokes a candidate on write failure", async () => {
	const save = vi.fn(() => {
		throw Error("disk unavailable");
	});
	const host = createBitwardenRelayHost(
		binding,
		async () => () => async () => new Response(null, { status: 200 }),
		save,
	);
	await host.pin(binding, old, "stage", read, "one");
	await expect(
		host.pin(binding, old, "authorize", read, "two"),
	).rejects.toThrow();
	await host.pin(binding, old, "authorize", read, "one");
	expect(save).not.toHaveBeenCalled();
	await expect(
		host.pin(binding, old, "complete", read, "one"),
	).rejects.toThrow();
	expect(save).toHaveBeenCalledWith(old, "one");
	expect((await host.handle(request(old))).status).toBe(503);
	host.close();
});
