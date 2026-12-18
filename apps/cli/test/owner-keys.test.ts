import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type OpenedSecretStore, secretStoreLocatorPath } from "@hobo/ci";
import { createTrustedVault } from "@hobo/core";
import { createMemorySecretsPort } from "@hobo/identity-core";
import { afterEach, describe, expect, it } from "vitest";
import { createFileOneTimeActionStore } from "../src/one-time-action-store-file.js";
import {
	CLAIM_ACTION_KEY,
	ownerKeys,
	PULUMI_STATE_KEY,
} from "../src/owner-key-vault.js";
import { loadOwnerKeys, ownerKeysFor } from "../src/owner-keys.js";

// The owner's keys live in their secret store and reach the composed process
// only through its trusted vault: provisioned once and reused by later runs,
// including on another machine that signs in to the same store.

const directories: string[] = [];
afterEach(async () => {
	ownerKeys.clear();
	for (const dir of directories.splice(0))
		await rm(dir, { recursive: true, force: true });
});

function memoryStore() {
	const port = createMemorySecretsPort({ id: "memory" });
	const store: OpenedSecretStore = {
		id: "infisical",
		port,
		reference: (name) => `infisical://proj/prod/hobo-cd/${name}`,
	};
	return { store, port, open: async () => store };
}

const live = (workdir: string) => ({
	HOBO_PULUMI_LIVE: "1",
	HOBO_PULUMI_WORKDIR: workdir,
});

describe("ownerKeysFor", () => {
	it("reads only the keys the verb uses", () => {
		expect(ownerKeysFor({ env: {}, verb: "up", subcommand: "" })).toEqual([]);
		expect(
			ownerKeysFor({ env: {}, verb: "claim", subcommand: "open" }),
		).toEqual([CLAIM_ACTION_KEY]);
		expect(
			ownerKeysFor({ env: live("/w"), verb: "up", subcommand: "" }),
		).toEqual([PULUMI_STATE_KEY]);
		for (const subcommand of ["status", "runs", "serve", "deploy", ""]) {
			expect(ownerKeysFor({ env: live("/w"), verb: "ci", subcommand })).toEqual(
				[],
			);
		}
		for (const subcommand of ["up", "down", "plan"]) {
			expect(ownerKeysFor({ env: live("/w"), verb: "ci", subcommand })).toEqual(
				[PULUMI_STATE_KEY],
			);
		}
		expect(
			ownerKeysFor({ env: live("/w"), verb: "ci", subcommand: "secret-store" }),
		).toEqual([CLAIM_ACTION_KEY]);
		expect(
			ownerKeysFor({
				env: live("/w"),
				verb: "claim",
				subcommand: "open",
				help: true,
			}),
		).toEqual([]);
		expect(
			ownerKeysFor({ env: live("/w"), verb: null, subcommand: "" }),
		).toEqual([]);
		// A disposable workspace keeps its key in memory; no store is needed.
		expect(
			ownerKeysFor({
				env: { HOBO_PULUMI_LIVE: "1" },
				verb: "up",
				subcommand: "",
			}),
		).toEqual([]);
	});
});

describe("loadOwnerKeys", () => {
	it("does not disclose a selected store's coordinates when a key is missing", async () => {
		const port = createMemorySecretsPort({ id: "memory" });
		const outcome = await loadOwnerKeys({
			env: {},
			cwd: tmpdir(),
			verb: "claim",
			subcommand: "open",
			vault: createTrustedVault(),
			open: async () => ({
				id: "1password",
				port,
				reference: () => "op://private-vault-coordinate/claim-key",
			}),
		});
		expect(outcome).toMatchObject({
			kind: "refused",
			code: "HOBO_OWNER_KEY_MISSING",
		});
		expect(JSON.stringify(outcome)).toContain(CLAIM_ACTION_KEY);
		expect(JSON.stringify(outcome)).not.toContain("private-vault-coordinate");
	});

	it("loads retained keys through an owner-selected workload store", async () => {
		const { store, port } = memoryStore();
		await port.put(CLAIM_ACTION_KEY, "synthetic-retained-key");
		const vault = createTrustedVault();
		let selected = "";
		const outcome = await loadOwnerKeys({
			cwd: tmpdir(),
			verb: "claim",
			subcommand: "open",
			vault,
			env: {
				HOBO_SECRET_STORE: "infisical",
				INFISICAL_PROJECT_ID: "fixture-owner-project",
				INFISICAL_IDENTITY_ID: "fixture-workload-identity",
				ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.example.test/request",
				ACTIONS_ID_TOKEN_REQUEST_TOKEN: "synthetic-workload-token",
			},
			ownerStoreDeps: {
				locator: { read: async () => ({}), write: async () => {} },
				openStore: async (id) => {
					selected = id;
					return { ok: true, store };
				},
			},
		});
		expect(outcome).toEqual({ kind: "loaded", keys: [CLAIM_ACTION_KEY] });
		expect(selected).toBe("infisical");
		expect(vault.reveal(CLAIM_ACTION_KEY)).toBe("synthetic-retained-key");
		vault.clear();
	});

	it("does not open the owner store for CI status when retained Pulumi is configured", async () => {
		let opened = false;
		const outcome = await loadOwnerKeys({
			env: live("/retained"),
			cwd: tmpdir(),
			verb: "ci",
			subcommand: "status",
			open: async () => {
				opened = true;
				throw new Error("store unavailable");
			},
			vault: createTrustedVault(),
		});
		expect(outcome).toEqual({ kind: "loaded", keys: [] });
		expect(opened).toBe(false);
	});

	it("loads the same pre-provisioned key on each machine", async () => {
		const workdir = await mkdtemp(path.join(tmpdir(), "hobo-owner-keys-"));
		directories.push(workdir);
		const { port, open } = memoryStore();
		await port.put(PULUMI_STATE_KEY, "owner-provisioned-passphrase");
		const first = createTrustedVault();
		const input = {
			env: live(workdir),
			cwd: workdir,
			verb: "up",
			subcommand: "",
			open,
		};
		expect(await loadOwnerKeys({ ...input, vault: first })).toEqual({
			kind: "loaded",
			keys: [PULUMI_STATE_KEY],
		});
		const made = first.reveal(PULUMI_STATE_KEY);
		expect(made).toBe("owner-provisioned-passphrase");
		const stored = await port.access(PULUMI_STATE_KEY);
		expect(stored.status === "ok" && stored.material).toBe(made);
		// A new machine: a new vault, the same store, the same key.
		const second = createTrustedVault();
		await loadOwnerKeys({ ...input, vault: second });
		expect(second.reveal(PULUMI_STATE_KEY)).toBe(made);
	});

	it("refuses concurrent initialization when the store has no atomic create", async () => {
		const workdir = await mkdtemp(path.join(tmpdir(), "hobo-owner-keys-"));
		directories.push(workdir);
		const { port, open } = memoryStore();
		const vaults = [createTrustedVault(), createTrustedVault()];
		const outcomes = await Promise.all(
			vaults.map((vault) =>
				loadOwnerKeys({
					env: live(workdir),
					cwd: workdir,
					verb: "up",
					subcommand: "",
					open,
					vault,
				}),
			),
		);
		expect(outcomes).toEqual([
			expect.objectContaining({
				kind: "refused",
				code: "HOBO_OWNER_KEY_MISSING",
			}),
			expect.objectContaining({
				kind: "refused",
				code: "HOBO_OWNER_KEY_MISSING",
			}),
		]);
		expect(vaults.map((vault) => vault.reveal(PULUMI_STATE_KEY))).toEqual([
			undefined,
			undefined,
		]);
		expect((await port.access(PULUMI_STATE_KEY)).status).not.toBe("ok");
	});

	it("refuses instead of falling back when the configured store cannot open or read", async () => {
		const workdir = await mkdtemp(path.join(tmpdir(), "hobo-owner-keys-"));
		directories.push(workdir);
		const env = { XDG_CONFIG_HOME: path.join(workdir, "config") };
		const locator = secretStoreLocatorPath(workdir, env);
		await mkdir(path.dirname(locator), { recursive: true });
		const { writeFile } = await import("node:fs/promises");
		await writeFile(locator, "{}");
		const input = {
			env,
			cwd: workdir,
			verb: "claim",
			subcommand: "open",
			vault: createTrustedVault(),
		};
		for (const open of [
			async () => undefined,
			async () => {
				throw new Error("sensitive detail");
			},
		]) {
			const outcome = await loadOwnerKeys({ ...input, open });
			expect(outcome).toMatchObject({
				kind: "refused",
				code: "HOBO_OWNER_STORE_UNAVAILABLE",
			});
			expect(JSON.stringify(outcome)).not.toContain("sensitive detail");
		}
		const { store } = memoryStore();
		store.port.access = async () => {
			throw new Error("sensitive detail");
		};
		expect(
			await loadOwnerKeys({ ...input, open: async () => store }),
		).toMatchObject({ kind: "refused", code: "HOBO_OWNER_STORE_UNAVAILABLE" });
	});

	it("refuses a retained workspace with state whose key the store does not hold", async () => {
		const workdir = await mkdtemp(path.join(tmpdir(), "hobo-owner-keys-"));
		directories.push(workdir);
		await mkdir(path.join(workdir, "state"));
		const { port, open } = memoryStore();
		const outcome = await loadOwnerKeys({
			env: live(workdir),
			cwd: workdir,
			verb: "up",
			subcommand: "",
			open,
			vault: createTrustedVault(),
		});
		expect(outcome).toMatchObject({
			kind: "refused",
			code: "HOBO_PULUMI_STATE_KEY_MISSING",
		});
		expect(JSON.stringify(outcome)).not.toContain("infisical://proj/");
		// Nothing was made up in its place.
		expect((await port.access(PULUMI_STATE_KEY)).status).not.toBe("ok");
	});

	it("reports no store when none opens, and opens none for a verb that needs no key", async () => {
		let opened = 0;
		const open = async () => {
			opened += 1;
			return undefined;
		};
		const base = { env: {}, cwd: tmpdir(), open, vault: createTrustedVault() };
		expect(
			await loadOwnerKeys({ ...base, verb: "claim", subcommand: "status" }),
		).toEqual({ kind: "no-store" });
		await loadOwnerKeys({ ...base, verb: "up", subcommand: "" });
		expect(opened).toBe(1);
	});
});

describe("the claim action store's key", () => {
	it.each(["shared", "injected"])(
		"seals with the %s vault's key and writes no key file",
		async (mode) => {
			const home = await mkdtemp(path.join(tmpdir(), "hobo-owner-claims-"));
			directories.push(home);
			const { open, port } = memoryStore();
			const injected = mode === "injected";
			const vault = injected ? createTrustedVault() : ownerKeys;
			const material = Buffer.alloc(32, 7).toString("base64");
			await port.put(CLAIM_ACTION_KEY, material);
			const input = {
				env: {},
				cwd: home,
				verb: "claim",
				subcommand: "open",
				open,
			};
			await loadOwnerKeys(injected ? { ...input, vault } : input);
			const key = vault.reveal(CLAIM_ACTION_KEY);
			expect(key).toBe(material);
			createFileOneTimeActionStore(injected ? { home, key } : { home });
			const { existsSync } = await import("node:fs");
			expect(existsSync(path.join(home, "claims", "action-key"))).toBe(false);
		},
	);
});
