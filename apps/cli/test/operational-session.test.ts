import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { InferenceUse, SessionRequest } from "@hobo/identity-core";
import { expect, it } from "vitest";
import { inferenceGrant } from "../src/operational-session.js";

it("gates effects, keeps help available and resumes through the default relay in the binary", () => {
	const home = mkdtempSync(join(tmpdir(), "hobo-session-"));
	try {
		const run = (ci: boolean, ...argv: string[]) =>
			spawnSync(
				process.execPath,
				[
					"--import",
					new URL("./support/verified-relay.mjs", import.meta.url).href,
					fileURLToPath(new URL("../dist/bin/hobo.js", import.meta.url)),
					...argv,
				],
				{
					cwd: home,
					env: {
						PATH: process.env.PATH,
						HOME: home,
						HOBO_HOME: home,
						HOBO_SESSION_MODE: "required",
						CI: ci ? "true" : "false",
					},
					encoding: "utf8",
					timeout: 30000,
				},
			);
		expect(run(true, "ci", "--help").status).toBe(0);
		const denied = run(true, "new", "app", "--json");
		expect(denied.status).toBe(1);
		expect(JSON.parse(denied.stdout)).toMatchObject({
			code: "HOBO_SESSION_REQUIRED",
		});
		expect(denied.stderr).not.toContain("ABCD-EFGH");
		const signed = run(false, "new", "app", "--json");
		expect(signed.status, signed.stderr).toBe(0);
		expect(signed.stderr.match(/ABCD-EFGH/g)).toHaveLength(1);
		expect(signed.stdout).not.toContain("ABCD-EFGH");
		expect(JSON.parse(signed.stdout)).toMatchObject({ ok: true });
	} finally {
		rmSync(home, { force: true, recursive: true });
	}
}, 100000);

it("rechecks authorization, account and policy on every inference turn", async () => {
	const session: SessionRequest = {
		issuer: "issuer",
		audience: "cli",
		tenant: "t",
		owner: "o",
		actor: { kind: "user", id: "o" },
		project: "p",
		version: 1,
		relay: "https://hobo-ci.vercel.app",
		handle: "test",
		port: "inference",
		resource: "codex",
		verb: "run",
	};
	const use: InferenceUse = {
		adapter: "codex",
		version: "1",
		provider: "codex",
		account: "account",
		tenant: "t",
		owner: "o",
		host: "owner",
		mode: "interactive",
		custody: "owner",
		billing: "subscription",
		data: "private",
		forwarded: false,
	};
	let revoked = false;
	let approved = true;
	const grant = await inferenceGrant({
		session,
		use,
		authority: {
			verify: async () => ({
				...session,
				scope: [{ port: "inference", resource: "codex", verbs: ["run"] }],
				revoked,
				expiresAtMs: Date.now() + 5000,
			}),
		},
		review: async () => ({
			use,
			reviewer: "reviewer",
			sources: ["https://terms.example"],
			approved,
			reviewedAtMs: 1,
			reviewDueMs: Date.now() + 5000,
			revoked: false,
		}),
	});
	await grant.verify(use.account);
	await expect(grant.verify("switched")).rejects.toThrow();
	approved = false;
	await expect(grant.verify(use.account)).rejects.toThrow();
	approved = true;
	revoked = true;
	await expect(grant.verify(use.account)).rejects.toThrow();
});
