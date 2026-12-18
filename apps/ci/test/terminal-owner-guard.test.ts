import { createHash, randomUUID } from "node:crypto";
import {
	chmodSync,
	closeSync,
	constants,
	existsSync,
	fsyncSync,
	mkdtempSync,
	openSync,
	readFileSync,
	realpathSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createTrustedVault } from "@hobo/core";
import { createMemorySecretsPort, type SecretsPort } from "@hobo/identity-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	loadOwnerSignInCache,
	saveOwnerSignInCache,
	scopeForOwnerProject,
} from "../src/owner-sign-in-cache-scope.js";
import { ownerStore } from "../src/owner-store.js";
import { ownerWriteGuard } from "../src/owner-write-guard.js";

function supportsOwnerGuard(): boolean {
	if (!Number.isSafeInteger(constants.O_NOFOLLOW) || constants.O_NOFOLLOW === 0)
		return false;
	const directory = mkdtempSync(join(tmpdir(), "hobo-owner-guard-probe-"));
	try {
		let current = realpathSync(directory);
		for (;;) {
			const handle = openSync(
				current,
				constants.O_RDONLY | constants.O_NOFOLLOW,
			);
			try {
				fsyncSync(handle);
			} finally {
				closeSync(handle);
			}
			const parent = dirname(current);
			if (parent === current) break;
			current = parent;
		}
		return true;
	} catch {
		return false;
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

let home: string;
let project: string;
let state: string;
let config: string;

beforeEach(async () => {
	home = await realpath(await mkdtemp(join(tmpdir(), "hobo-terminal-guard-")));
	project = join(home, "project");
	state = join(home, "state");
	config = join(home, "config");
	await mkdir(project);
	vi.stubEnv("XDG_STATE_HOME", state);
	vi.stubEnv("XDG_CONFIG_HOME", config);
	vi.stubEnv("HOME", home);
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await rm(home, { recursive: true, force: true });
});

async function openTerminalStore(cwd: string, port: SecretsPort) {
	const vault = createTrustedVault();
	vault.put("INFISICAL_TOKEN", `synthetic-${randomUUID()}`);
	const selected = await ownerStore("cd", vault, {
		cwd,
		env: {
			HOME: home,
			XDG_CONFIG_HOME: config,
			XDG_STATE_HOME: state,
			HOBO_SECRET_STORE: "infisical",
			INFISICAL_PROJECT_ID: "synthetic-project",
		},
		openStore: async (id) => ({
			ok: true,
			store: {
				id,
				port,
				reference: () => "synthetic-ref",
			},
		}),
	});
	if (!selected.opened) throw new Error("The terminal store did not open.");
	return selected.opened;
}

describe.runIf(supportsOwnerGuard())("terminal owner store guard", () => {
	it.each(["ci", "cd"] as const)(
		"keeps a %s sign-in through first guard creation and retires its machine key",
		(family) => {
			const scope = scopeForOwnerProject(family, project);
			const vault = createTrustedVault();
			const token = `synthetic-${randomUUID()}`;
			vault.put("INFISICAL_TOKEN", token);
			saveOwnerSignInCache(scope, vault);
			vault.clear();
			const file = join(
				state,
				"hobo",
				"owner-write-guards",
				createHash("sha256").update(scope).digest("hex"),
			);
			const original = readFileSync(`${file}.sign-ins`);
			expect(loadOwnerSignInCache(scope)).toEqual({ INFISICAL_TOKEN: token });
			const guard = ownerWriteGuard(scope, project);
			const first = guard.currentSelection();
			expect(loadOwnerSignInCache(scope)).toEqual({ INFISICAL_TOKEN: token });
			expect(existsSync(`${file}.seal-key`)).toBe(false);
			expect(readFileSync(`${file}.sign-ins`)).not.toEqual(original);
			expect(ownerWriteGuard(scope, project).currentSelection()).toEqual(first);
			guard.changeGeneration(first.generation);
			expect(loadOwnerSignInCache(scope)).toBeUndefined();
			unlinkSync(`${file}.sqlite`);
			writeFileSync(`${file}.sign-ins`, original);
			ownerWriteGuard(scope, project).currentSelection();
			expect(loadOwnerSignInCache(scope)).toBeUndefined();
		},
	);
	it("never adopts a previously unsafe cache, even after permissions are repaired", () => {
		const scope = scopeForOwnerProject("ci", project);
		const vault = createTrustedVault();
		vault.put("BWS_ACCESS_TOKEN", `synthetic-${randomUUID()}`);
		saveOwnerSignInCache(scope, vault);
		vault.clear();
		const file = join(
			state,
			"hobo",
			"owner-write-guards",
			`${createHash("sha256").update(scope).digest("hex")}.sign-ins`,
		);
		chmodSync(file, 0o644);
		const guard = ownerWriteGuard(scope, project);
		guard.currentSelection();
		chmodSync(file, 0o600);
		guard.currentSelection();
		expect(loadOwnerSignInCache(scope)).toBeUndefined();
	});
	it("writes through the default file locator and clears the guard", async () => {
		const memory = createMemorySecretsPort({ id: "memory" });
		const store = await openTerminalStore(project, memory);
		expect(store.withWriteLock).toEqual(expect.any(Function));
		await store.port.put("HOBO_CD_ONE", "synthetic-one");
		await store.port.put("HOBO_CD_TWO", "synthetic-two");
		expect(await memory.access("HOBO_CD_ONE")).toMatchObject({
			status: "ok",
			material: "synthetic-one",
		});
		expect(await memory.access("HOBO_CD_TWO")).toMatchObject({
			status: "ok",
			material: "synthetic-two",
		});
		expect(() =>
			ownerWriteGuard(`cd\u0000${project}`, project).assertClear(),
		).not.toThrow();
	});

	it("does not write when the shared scope is marked uncertain", async () => {
		const memory = createMemorySecretsPort({ id: "memory" });
		const store = await openTerminalStore(project, memory);
		ownerWriteGuard(`cd\u0000${project}`, project).markUncertain();
		await expect(
			store.port.put("HOBO_CD_EXAMPLE", "synthetic"),
		).rejects.toThrow(/uncertain outcome/u);
		expect(await memory.access("HOBO_CD_EXAMPLE")).toMatchObject({
			status: "denied",
			code: "secret-not-found",
		});
	});

	it("does not write while another owner holds the guard nonce", async () => {
		const memory = createMemorySecretsPort({ id: "memory" });
		const store = await openTerminalStore(project, memory);
		let release: () => void = () => undefined;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let started: () => void = () => undefined;
		const inside = new Promise<void>((resolve) => {
			started = resolve;
		});
		const running = ownerWriteGuard(`cd\u0000${project}`, project).run(
			async () => {
				started();
				await held;
			},
			() => false,
		);
		try {
			await inside;
			await expect(
				store.port.put("HOBO_CD_EXAMPLE", "synthetic"),
			).rejects.toThrow(/uncertain outcome/u);
			expect(await memory.access("HOBO_CD_EXAMPLE")).toMatchObject({
				status: "denied",
				code: "secret-not-found",
			});
		} finally {
			release();
			await running;
		}
	});

	it("refuses a write when the guard is unavailable", async () => {
		const memory = createMemorySecretsPort({ id: "memory" });
		const store = await openTerminalStore(join(home, "missing"), memory);
		await expect(
			store.port.put("HOBO_CD_EXAMPLE", "synthetic"),
		).rejects.toThrow(/unavailable/u);
		expect(await memory.access("HOBO_CD_EXAMPLE")).toMatchObject({
			status: "denied",
			code: "secret-not-found",
		});
	});
});
