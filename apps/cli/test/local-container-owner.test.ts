import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { resolveLocalContainerSecrets } from "../src/local-containers.js";
import { LocalStateLockBusyError } from "../src/local-state-lock.js";
import type { OwnerStoreEntries } from "../src/owner-store-session.js";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(
		roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
	);
});

function hash(input: string) {
	return createHash("sha256").update(input).digest("hex");
}

const keys = { PASSWORD: "hex", VAULT: "base64" };
const password = Buffer.alloc(32, 0xab).toString("hex");
const vault = Buffer.alloc(32, 0xcd).toString("base64");

async function fixture(secrets: Record<string, string> = keys) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "hobo-owner-")));
	roots.push(root);
	const projectDir = join(root, "fixture");
	const hoboHome = join(root, "home");
	const approvals = join(hoboHome, "local-containers");
	await mkdir(projectDir);
	await mkdir(approvals, { recursive: true, mode: 0o700 });
	const id = hash(projectDir);
	const prefix = `HOBO_${id.slice(0, 16).toUpperCase()}_`;
	const policy = JSON.stringify({
		schemaVersion: "hobo.local-containers/v1",
		projectDir,
		composeSha256: hash("fixture"),
		images: { web: `sha256:${hash("web")}` },
		assets: {},
		files: {},
		secrets,
	});
	await writeFile(join(approvals, `${id}.json`), policy, { mode: 0o600 });
	const values = new Map<string, string>();
	const ownerEntries = {
		read: vi.fn(async (name: string) => values.get(name)),
		write: vi.fn(async (name: string, value: string) => {
			values.set(name, value);
		}),
	} satisfies OwnerStoreEntries;
	const input = {
		projectDir,
		hoboHome,
		digest: `sha256:${hash(policy)}`,
		ownerEntries,
	};
	const volumes = vi.fn(async (_projectName: string) => false);
	return {
		input,
		ownerEntries,
		values,
		volumes,
		passwordKey: `${prefix}PASSWORD`,
		vaultKey: `${prefix}VAULT`,
		projectName: `hobo-${id.slice(0, 20)}`,
		resolve: () => resolveLocalContainerSecrets(input, volumes),
	};
}

it("writes missing credentials only once and reuses the persisted values by project", async () => {
	const app = await fixture();
	const initial = await app.resolve();
	expect(app.volumes).toHaveBeenCalledWith(app.projectName);
	expect(app.ownerEntries.write).toHaveBeenCalledTimes(2);
	expect(initial.PASSWORD).toMatch(/^[0-9a-f]{64}$/u);
	expect(initial.VAULT).toMatch(/^[A-Za-z0-9+/]{43}=$/u);
	expect(initial).toEqual({
		PASSWORD: app.values.get(app.passwordKey),
		VAULT: app.values.get(app.vaultKey),
	});
	await expect(app.resolve()).resolves.toEqual(initial);
	app.volumes.mockResolvedValue(true);
	await expect(app.resolve()).resolves.toEqual(initial);
	expect(app.ownerEntries.write).toHaveBeenCalledTimes(2);
});

it("retains valid owner entries while creating a missing credential on first deployment", async () => {
	const app = await fixture();
	app.values.set(app.passwordKey, password);
	const initial = await app.resolve();
	expect(initial.PASSWORD).toBe(password);
	expect(app.ownerEntries.write).toHaveBeenCalledTimes(1);
	expect(app.ownerEntries.write).toHaveBeenCalledWith(
		app.vaultKey,
		initial.VAULT,
	);
});

it("refuses to replace missing credentials when the project already has data", async () => {
	const app = await fixture();
	app.volumes.mockResolvedValue(true);
	app.values.set(app.passwordKey, password);
	await expect(app.resolve()).rejects.toThrow("Restore the original");
	expect(app.ownerEntries.write).not.toHaveBeenCalled();
	expect(app.values.get(app.passwordKey)).toBe(password);
	app.values.set(app.vaultKey, vault);
	await expect(app.resolve()).resolves.toEqual({
		PASSWORD: password,
		VAULT: vault,
	});
});

it.each([
	["wrong length", password.slice(2), vault],
	["noncanonical hex", password.toUpperCase(), vault],
	["noncanonical base64", password, vault.slice(0, -1)],
])(
	"rejects %s without overwriting owner values",
	async (_reason, storedPassword, storedVault) => {
		const app = await fixture();
		app.values.set(app.passwordKey, storedPassword);
		app.values.set(app.vaultKey, storedVault);
		await expect(app.resolve()).rejects.toThrow("Restore the original");
		expect(app.ownerEntries.write).not.toHaveBeenCalled();
	},
);

it("does not return an unconfirmed owner-store write", async () => {
	const app = await fixture();
	app.ownerEntries.write.mockResolvedValueOnce(undefined);
	await expect(app.resolve()).rejects.toThrow("Restore the original");
	expect(app.values.size).toBe(0);
});

it("fails closed on missing volume evidence and releases the credential lock", async () => {
	const app = await fixture();
	app.volumes.mockRejectedValueOnce(new Error("volume inventory unavailable"));
	await expect(app.resolve()).rejects.toThrow("volume inventory unavailable");
	expect(app.ownerEntries.read).not.toHaveBeenCalled();
	expect(app.ownerEntries.write).not.toHaveBeenCalled();
	await expect(app.resolve()).resolves.toHaveProperty("PASSWORD");
});

it("blocks a concurrent writer for the same owner approval", async () => {
	const app = await fixture();
	app.volumes.mockImplementationOnce(async () => {
		await expect(app.resolve()).rejects.toBeInstanceOf(LocalStateLockBusyError);
		expect(app.ownerEntries.write).not.toHaveBeenCalled();
		return false;
	});
	const original = await app.resolve();
	expect(app.volumes).toHaveBeenCalledTimes(1);
	await expect(app.resolve()).resolves.toEqual(original);
	expect(app.ownerEntries.write).toHaveBeenCalledTimes(2);
});

it("opens no entries or volume inventory for empty or stale policy", async () => {
	for (const secrets of [{}, keys]) {
		const app = await fixture(secrets);
		if (Object.keys(secrets).length) {
			await expect(
				resolveLocalContainerSecrets(
					{ ...app.input, digest: `sha256:${hash("changed")}` },
					app.volumes,
				),
			).rejects.toThrow("Local approval changed");
		} else await expect(app.resolve()).resolves.toEqual({});
		expect(app.volumes).not.toHaveBeenCalled();
		expect(app.ownerEntries.write).not.toHaveBeenCalled();
		expect(app.ownerEntries.read).not.toHaveBeenCalled();
	}
});
