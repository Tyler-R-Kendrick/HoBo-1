import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createCommandShell } from "@hobo/commands/shell";
import { afterEach, expect, it, vi } from "vitest";
import {
	HOBO_PROFILE_SCHEMA,
	loadHoboProfile,
	profilePath,
	saveHoboProfile,
	upsertLoginProfile,
} from "../src/hobo-profile.js";
import { createBrokerAwareLoginCommand } from "../src/login-command.js";
import { projectSessionPath } from "../src/profile-files.js";
import { createRelayOwnerSessions } from "../src/relay-owner-session.js";

const roots: string[] = [];
afterEach(() => {
	for (const path of roots.splice(0))
		rmSync(path, { recursive: true, force: true });
});
function setup() {
	const cwd = mkdtempSync(join(tmpdir(), "hobo-signout-"));
	roots.push(cwd);
	const home = join(cwd, "account");
	const file = profilePath(home);
	const project = projectSessionPath(cwd);
	const relay = createRelayOwnerSessions({
		fetch: async () => {
			throw new Error("unexpected relay");
		},
		now: Date.now,
		sleep: async () => {},
	});
	const close = vi.fn(relay.close);
	const begin = vi.fn(relay.begin);
	const command = createBrokerAwareLoginCommand({
		env: { HOBO_HOME: home },
		relay: { sessions: { ...relay, close, begin } },
	});
	const cli = createCommandShell({ commands: { login: command } });
	const logout = (...args: string[]) =>
		cli.run(["login", "--logout", "--json", ...args], { cwd });
	return { cwd, home, file, project, close, begin, logout, cli };
}
const token = "local-session-canary";
const session = {
	principal: { kind: "user", id: "user:test" },
	tenant: "test",
	token,
	issuedAt: "2026-01-01T00:00:00Z",
} as const;
const profile = {
	schemaVersion: HOBO_PROFILE_SCHEMA,
	updatedAt: session.issuedAt,
	session,
	activeRail: "primary",
	defaultBrokerUri: "https://broker.example",
	defaultStation: { id: "station:test" },
	alchemyAuth: {
		workspaceId: "workspace",
		ownerPrincipalId: "owner",
		profileName: "example",
		stage: "test",
		vaultProvider: "owner-store",
		issuerOrigin: "https://auth.example",
		basePath: "/auth",
		signingKeyLocator: "owner://HOBO_AUTH_SECRET",
		storageKind: "sqlite-local",
		boxId: "box",
		sessionId: "other-session",
		handleDigest: `sha256:${"1".repeat(64)}`,
		signingKeyFingerprint: `sha256:${"2".repeat(64)}`,
		expiresAtMs: 5,
		allowCrossBoxReuse: false,
	},
	extension: { retained: true },
} as const;

it("clears only local HoBo state and idempotently closes the process session", async () => {
	const { home, file, project, close, begin, logout } = setup();
	saveHoboProfile(home, profile);
	mkdirSync(join(project, ".."), { recursive: true });
	writeFileSync(project, JSON.stringify(session));
	const result = await logout();
	expect(result.exitCode).toBe(0);
	expect(result.stdout + result.stderr).not.toContain(token);
	expect(JSON.parse(result.stdout)).toMatchObject({
		data: { profileSessionCleared: true },
		message: expect.stringMatching(/issuer/),
	});
	expect(close).toHaveBeenCalledTimes(1);
	expect(begin).not.toHaveBeenCalled();
	expect(existsSync(project)).toBe(false);
	const content = readFileSync(file, "utf8");
	const { session: removed, updatedAt: previous, ...kept } = profile;
	expect(content).not.toContain(removed.token);
	expect(JSON.parse(content)).toEqual({
		...kept,
		updatedAt: expect.any(String),
	});
	expect(JSON.parse(content).updatedAt).not.toBe(previous);
	expect(JSON.parse((await logout()).stdout).data.profileSessionCleared).toBe(
		false,
	);
	expect(readFileSync(file, "utf8")).toBe(content);
});

it("secures profile replacement and matching project credentials without printing a token", async () => {
	const { cwd, home, project, file, logout } = setup();
	const login = createBrokerAwareLoginCommand({
		env: { HOBO_HOME: home },
		session,
	});
	const result = await createCommandShell({ commands: { login } }).run(
		["login", "--json"],
		{ cwd },
	);
	expect(result.exitCode).toBe(0);
	expect(result.stdout + result.stderr).not.toContain(token);
	expect(JSON.parse(readFileSync(project, "utf8"))).toEqual(session);
	const old = lstatSync(file);
	if (process.platform !== "win32") {
		expect(old.mode & 0o777).toBe(0o600);
		expect(lstatSync(project).mode & 0o777).toBe(0o600);
		expect(lstatSync(home).mode & 0o777).toBe(0o700);
		chmodSync(file, 0o644);
	}
	upsertLoginProfile({ ...session, hoboHome: home, token: "different" });
	if (process.platform !== "win32") {
		expect(lstatSync(file).ino).not.toBe(old.ino);
		expect(lstatSync(file).mode & 0o777).toBe(0o600);
	}
	expect(readdirSync(home)).toEqual(["profile.json"]);
	expect((await logout()).exitCode).toBe(0);
	expect(JSON.parse(readFileSync(project, "utf8"))).toEqual(session);
});

it("rejects mixed and malformed requests without changing a session or starting sign-in", async () => {
	const { cwd, home, file, cli, close, begin } = setup();
	saveHoboProfile(home, profile);
	const original = readFileSync(file, "utf8");
	for (const args of [
		["--logout", "--relay", "https://other.example"],
		["--broker", "https://other.example", "--logout"],
		["--logout", "--logout"],
		["--logout=false"],
		["--logout", "--revoke"],
		["--logout", "--unsupported"],
		["--logout", "extra"],
		["--", "--logout"],
		["logout"],
	]) {
		expect((await cli.run(["login", ...args], { cwd })).exitCode).not.toBe(0);
	}
	expect(
		(await cli.run(["login", "--logout", "--help"], { cwd })).exitCode,
	).toBe(0);
	expect(readFileSync(file, "utf8")).toBe(original);
	expect(close).not.toHaveBeenCalled();
	expect(begin).not.toHaveBeenCalled();
});

it("leaves a malformed profile untouched and reports no credential details", async () => {
	const { home, file, logout } = setup();
	mkdirSync(home);
	const malformed = JSON.stringify({ ...profile, schemaVersion: "future" });
	writeFileSync(file, malformed);
	const result = await logout();
	expect(result.exitCode).not.toBe(0);
	expect(result.stdout + result.stderr).not.toContain(token);
	expect(readFileSync(file, "utf8")).toBe(malformed);
});

it.skipIf(process.platform === "win32")(
	"never follows or replaces a symlink or hard link",
	async () => {
		for (const link of [symlinkSync, linkSync]) {
			const { home, cwd, file, logout } = setup();
			const other = join(cwd, "other");
			mkdirSync(home);
			const contents = JSON.stringify(profile);
			writeFileSync(other, contents);
			link(other, file);
			expect(loadHoboProfile(home)).toBeNull();
			expect(() => saveHoboProfile(home, profile)).toThrow();
			expect((await logout()).exitCode).not.toBe(0);
			expect(readFileSync(other, "utf8")).toBe(contents);
			expect(readdirSync(home)).toEqual(["profile.json"]);
		}
	},
);

it("allows the installed binary to log out while unattended, with no issuer or relay access", () => {
	const { cwd, home, file } = setup();
	saveHoboProfile(home, profile);
	const result = spawnSync(
		process.execPath,
		[
			fileURLToPath(new URL("../dist/bin/hobo-launcher.js", import.meta.url)),
			"login",
			"--logout",
			"--home",
			home,
			"--json",
		],
		{
			cwd,
			encoding: "utf8",
			timeout: 30000,
			env: {
				HOME: cwd,
				PATH: process.env.PATH,
				CI: "true",
				HOBO_SESSION_MODE: "required",
				HOBO_OIDC_ISSUER: "invalid",
			},
		},
	);
	expect(result.status).toBe(0);
	expect(JSON.parse(result.stdout).data.profileSessionCleared).toBe(true);
	expect(result.stderr).toBe("");
	expect(readFileSync(file, "utf8")).not.toContain(token);
}, 35000);

it("allows offline fleet help and local token deletion while status stays gated", () => {
	const { cwd } = setup();
	const file = join(cwd, "person.json");
	writeFileSync(file, "private-fixture");
	const run = (...args: string[]) =>
		spawnSync(
			process.execPath,
			[
				fileURLToPath(new URL("../dist/bin/hobo-launcher.js", import.meta.url)),
				"fleet",
				"--json",
				...args,
			],
			{
				cwd,
				encoding: "utf8",
				timeout: 30000,
				env: {
					HOME: cwd,
					HOBO_FLEET_HOME: cwd,
					PATH: process.env.PATH,
					CI: "true",
					HOBO_SESSION_MODE: "required",
				},
			},
		);
	const help = run("logout", "--help");
	expect(help.status).toBe(0);
	expect(existsSync(file)).toBe(true);
	const logout = run("logout");
	expect(logout.status).toBe(0);
	expect(JSON.parse(logout.stdout).ok).toBe(true);
	expect(logout.stdout + logout.stderr).not.toContain("private-fixture");
	expect(existsSync(file)).toBe(false);
	expect(JSON.parse(run("status").stdout).code).toBe("HOBO_SESSION_REQUIRED");
}, 100000);

it("never echoes embedded broker credentials", async () => {
	const { cwd, home } = setup();
	const login = createBrokerAwareLoginCommand({
		env: { HOBO_HOME: home },
		session,
	});
	const result = await createCommandShell({ commands: { login } }).run(
		[
			"login",
			"--json",
			"--broker",
			"https://owner:sensitive@broker.example/?key=sensitive",
		],
		{ cwd },
	);
	expect(result.exitCode).toBe(0);
	expect(result.stdout + result.stderr).not.toContain("sensitive");
});

it.skipIf(process.platform === "win32")(
	"refuses a redirected project session before changing the profile",
	async () => {
		const { cwd, home, file, project } = setup();
		saveHoboProfile(home, profile);
		const original = readFileSync(file, "utf8");
		mkdirSync(join(cwd, ".hobo"));
		symlinkSync(file, project);
		const login = createBrokerAwareLoginCommand({
			env: { HOBO_HOME: home },
			session,
		});
		const result = await createCommandShell({ commands: { login } }).run(
			["login", "--json"],
			{ cwd },
		);
		expect(result.exitCode).not.toBe(0);
		expect(readFileSync(file, "utf8")).toBe(original);
		expect(lstatSync(project).isSymbolicLink()).toBe(true);
		expect(result.stdout + result.stderr).not.toContain(token);
	},
);
