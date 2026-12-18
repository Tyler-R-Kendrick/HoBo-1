import {
	chmodSync,
	linkSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createComposedHoboCli } from "../src/cli.js";
import type { DoctorHost } from "../src/doctor-assistance.js";
import { profilePath, upsertLoginProfile } from "../src/hobo-profile.js";

function fixture() {
	const home = mkdtempSync(join(tmpdir(), "private-doctor-"));
	onTestFinished(() => rmSync(home, { force: true, recursive: true }));
	const file = profilePath(home);
	const actor = { kind: "user", id: "user:owner" } as const;
	upsertLoginProfile({
		hoboHome: home,
		principal: actor,
		tenant: "private-tenant",
		token: "raw-secret",
	});
	chmodSync(file, 0o644);
	const mode = () => statSync(file).mode & 0o777;
	const session = {
		issuer: "issuer",
		audience: "cli",
		tenant: "private-tenant",
		owner: actor.id,
		actor,
		project: home,
		version: 1,
		relay: "https://hobo-ci.vercel.app",
		handle: "handle",
	};
	const state = {
		revoked: false,
		fix: true,
		text: "protect-profile",
		delegated: true,
	};
	const run = vi.fn(async ({ prompt }: { prompt: string }) => {
		expect(prompt).not.toContain(home);
		return { text: state.text, usage: { inputTokens: 50, outputTokens: 1 } };
	});
	const host: DoctorHost = {
		home,
		session,
		authority: {
			verify: async () => {
				const scope = [
					{
						port: "doctor",
						resource: "profile",
						verbs: state.fix ? ["assist", "fix"] : ["assist"],
					},
					{ port: "inference", resource: "local", verbs: ["run"] },
				];
				return {
					...session,
					scope,
					revoked: state.revoked,
					expiresAtMs: Date.now() + 60000,
					delegation: {
						scope,
						revoked: !state.delegated,
						expiresAtMs: Date.now() + 60000,
					},
				};
			},
		},
		use: {
			adapter: "local",
			version: "1",
			provider: "fixture",
			account: "private-account",
			tenant: session.tenant,
			owner: session.owner,
			host: "worker",
			mode: "delegated",
			custody: "workload",
			billing: "local",
			data: "private",
			forwarded: false,
		},
		review: async () => ({
			use: host.use,
			reviewer: "operator",
			sources: ["https://policy.example"],
			approved: true,
			revoked: false,
			reviewedAtMs: 1,
			reviewDueMs: Date.now() + 60000,
		}),
		runner: async () => ({ run }),
	};
	const command = (...flags: string[]) =>
		createComposedHoboCli({ doctorHost: host }).run(
			["doctor", "--home", home, "--json", ...flags],
			{ cwd: home },
		);
	return { command, run, state, file, mode, home, host };
}
it("keeps ordinary diagnostics local and limits the assistant to finding IDs", async () => {
	const f = fixture();
	expect((await f.command()).exitCode).toBe(0);
	expect(f.run).not.toHaveBeenCalled();
	const first = await f.command("--assist");
	expect(first.exitCode, first.stdout).toBe(0);
	expect(JSON.parse(first.stdout).data.assistance.priority).toBe(
		"protect-profile",
	);
	expect(JSON.stringify(f.run.mock.calls)).not.toMatch(
		/private-|raw-secret|handle|owner:|user:owner/,
	);
	expect(f.mode()).toBe(0o644);
});
it("repairs and verifies only approved permissions, preserving content and skipping inference", async () => {
	const f = fixture(),
		before = readFileSync(f.file);
	const first = await f.command("--fix");
	expect(JSON.parse(first.stdout).data.assistance.repair).toBe("verified");
	expect(f.mode()).toBe(0o600);
	expect(readFileSync(f.file)).toEqual(before);
	expect(
		JSON.parse((await f.command("--fix")).stdout).data.assistance.repair,
	).toBe("unchanged");
	expect(f.run).not.toHaveBeenCalled();
});
it("refuses missing grants, revocation during a turn, malformed replies, aliases and extra links", async () => {
	const f = fixture();
	f.state.fix = false;
	expect((await f.command("--assist", "--fix")).exitCode).not.toBe(0);
	expect(f.run).not.toHaveBeenCalled();
	f.state.fix = true;
	f.state.text = "execute private-command";
	const bad = await f.command("--assist", "--fix");
	expect(bad.exitCode).not.toBe(0);
	expect(bad.stdout + bad.stderr).not.toContain("private-command");
	f.run.mockImplementationOnce(async () => {
		f.state.revoked = true;
		return {
			text: "protect-profile",
			usage: { inputTokens: 1, outputTokens: 1 },
		};
	});
	expect((await f.command("--assist", "--fix")).exitCode).not.toBe(0);
	f.state.revoked = false;
	linkSync(f.file, join(f.home, "copy"));
	expect((await f.command("--fix")).exitCode).not.toBe(0);
	expect(f.mode()).toBe(0o644);
});
it("requires current agent delegation and a matching project", async () => {
	const f = fixture();
	Object.assign(f.host.session, { actor: { kind: "agent", id: "bot" } });
	f.state.delegated = false;
	expect((await f.command("--assist")).exitCode).not.toBe(0);
	expect(f.run).not.toHaveBeenCalled();
	f.state.delegated = true;
	expect((await f.command("--assist")).exitCode).toBe(0);
	Object.assign(f.host.session, { project: "other" });
	expect((await f.command("--fix")).exitCode).not.toBe(0);
	expect(f.mode()).toBe(0o644);
});

it("verifies an existing owner through OIDC and never starts device login", async () => {
	const { createInMemoryKms, JwtSvidIssuer } = await import(
		"@hobo/identity-core"
	);
	const { assistDoctor } = await import("../src/doctor-assistance.js");
	const f = fixture();
	const principal = { kind: "user", id: "user:owner" } as const;
	const kms = createInMemoryKms();
	kms.generateRsaKey("test");
	const origin = "https://issuer.example.test";
	const issuer = new JwtSvidIssuer({
		issuerUrl: origin,
		kms,
		activeKeyId: "test",
		jwksKeyIds: ["test"],
	});
	const requests: string[] = [];
	const invoke = () =>
		assistDoctor({
			home: f.home,
			project: f.home,
			assist: false,
			fix: true,
			diagnostics: {
				hosting: "ready",
				identity: false,
				bindings: false,
				messaging: false,
				toolchain: false,
			},
			direct: {
				env: { HOBO_OIDC_ISSUER: origin },
				fetch: async (url) => {
					requests.push(String(url));
					if (String(url) === `${origin}/.well-known/openid-configuration`)
						return Response.json({
							...issuer.discovery(),
							device_authorization_endpoint: `${origin}/device`,
							token_endpoint: `${origin}/token`,
						});
					if (String(url) === `${origin}/.well-known/jwks.json`)
						return Response.json(issuer.jwks());
					throw Error("Unexpected login");
				},
			},
		});
	await expect(invoke()).rejects.toThrow();
	expect(f.mode()).toBe(0o644);
	const now = Math.floor(Date.now() / 1000);
	const token = await issuer.signJwtSvid({
		sub: principal.id,
		parentPrincipal: principal,
		aud: "hobo-cli",
		tenant: "private-tenant",
		codeVersion: { digest: "sha256:abc", version: "1" },
		scope: [],
		iat: now,
		nbf: now - 1,
		exp: now + 600,
	});
	upsertLoginProfile({
		hoboHome: f.home,
		principal,
		tenant: "private-tenant",
		token,
	});
	chmodSync(f.file, 0o644);
	await expect(invoke()).resolves.toMatchObject({ repair: "verified" });
	expect(f.mode()).toBe(0o600);
	expect(requests).toEqual([
		`${origin}/.well-known/openid-configuration`,
		`${origin}/.well-known/jwks.json`,
	]);
});

it("does not mutate a replaced profile on a combined request", async () => {
	const f = fixture();
	f.run.mockImplementationOnce(async () => {
		upsertLoginProfile({
			hoboHome: f.home,
			principal: { kind: "user", id: "user:owner" },
			tenant: "private-tenant",
			token: "another-secret",
		});
		chmodSync(f.file, 0o644);
		return {
			text: "protect-profile",
			usage: { inputTokens: 1, outputTokens: 1 },
		};
	});
	expect((await f.command("--assist", "--fix")).exitCode).not.toBe(0);
	expect(f.mode()).toBe(0o644);
});
