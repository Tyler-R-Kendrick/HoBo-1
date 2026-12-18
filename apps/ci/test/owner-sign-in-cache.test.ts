import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { KEPT_STORE_SIGN_INS } from "../src/owner-channel.js";
import {
	OwnerSelectionInvalidError,
	OwnerSignInCacheUnavailableError,
	type OwnerSignInEntries,
	ownerSignInCache,
} from "../src/owner-sign-in-cache.js";
import {
	deriveOwnerSignInCacheKey,
	scopeForOwnerProject,
} from "../src/owner-sign-in-cache-scope.js";

const SECRET = "synthetic-infisical-token";
const OTHER_SECRET = "synthetic-bw-client-secret";

let home: string;
let state: string;

function sealingKey(byte: number): Uint8Array {
	return Buffer.alloc(32, byte);
}

function cacheFile(scope: string): string {
	const name = createHash("sha256").update(scope).digest("hex");
	return join(state, "hobo", "owner-write-guards", `${name}.sign-ins`);
}

function everyKeptSignIn(): OwnerSignInEntries {
	const entries: OwnerSignInEntries = {};
	for (const name of KEPT_STORE_SIGN_INS) entries[name] = `synthetic-${name}`;
	return entries;
}

beforeEach(async () => {
	home = await realpath(await mkdtemp(join(tmpdir(), "hobo-sign-in-cache-")));
	state = join(home, "state");
	vi.stubEnv("HOME", home);
	vi.stubEnv("XDG_STATE_HOME", state);
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await rm(home, { recursive: true, force: true });
});

describe("owner sign-in cache", () => {
	it("seals kept sign-ins under the owner write-guard state directory", () => {
		const scope = "ci\u0000synthetic-project";
		const entries = {
			INFISICAL_TOKEN: SECRET,
			BW_CLIENTSECRET: OTHER_SECRET,
		} satisfies OwnerSignInEntries;
		const cache = ownerSignInCache({ scope, sealingKey: sealingKey(1) });
		cache.seal(entries);
		const file = cacheFile(scope);
		const text = readFileSync(file, "utf8");
		expect(text).not.toContain(SECRET);
		expect(text).not.toContain(OTHER_SECRET);
		expect(text).not.toContain("synthetic-project");
		expect(text).not.toContain("INFISICAL_TOKEN");
		expect(JSON.parse(text)).toEqual({
			v: 1,
			sealed: expect.stringMatching(/^[A-Za-z0-9_-]{40,}$/u),
		});
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(
			statSync(join(state, "hobo", "owner-write-guards")).mode & 0o777,
		).toBe(0o700);
		expect(readdirSync(join(state, "hobo", "owner-write-guards"))).toEqual([
			`${createHash("sha256").update(scope).digest("hex")}.sign-ins`,
		]);
		expect(cache.unseal()).toEqual(entries);
	});

	it("round-trips every kept store sign-in and replaces a scope as a whole", () => {
		const scope = "cd\u0000synthetic-project";
		const cache = ownerSignInCache({ scope, sealingKey: sealingKey(2) });
		const entries = everyKeptSignIn();
		cache.seal(entries);
		expect(cache.unseal()).toEqual(entries);
		const first = readFileSync(cacheFile(scope), "utf8");
		cache.seal(entries);
		expect(readFileSync(cacheFile(scope), "utf8")).not.toBe(first);
		cache.seal({ OP_CONNECT_TOKEN: "synthetic-op-connect-token" });
		expect(cache.unseal()).toEqual({
			OP_CONNECT_TOKEN: "synthetic-op-connect-token",
		});
		cache.seal({});
		expect(cache.unseal()).toEqual({});
		cache.clear();
		expect(cache.unseal()).toBeUndefined();
		cache.clear();
	});

	it("keeps each scope's sealed file bound to that scope and sealing key", () => {
		const scope = "ci\u0000synthetic-project";
		const other = "cd\u0000synthetic-project";
		const key = sealingKey(3);
		const entries = { INFISICAL_TOKEN: SECRET } satisfies OwnerSignInEntries;
		const cache = ownerSignInCache({ scope, sealingKey: key });
		cache.seal(entries);
		ownerSignInCache({ scope: other, sealingKey: key }).seal({
			BWS_ACCESS_TOKEN: "synthetic-bws-token",
		});
		expect(cache.unseal()).toEqual(entries);
		expect(
			ownerSignInCache({ scope: other, sealingKey: key }).unseal(),
		).toEqual({ BWS_ACCESS_TOKEN: "synthetic-bws-token" });
		writeFileSync(cacheFile(other), readFileSync(cacheFile(scope)));
		chmodSync(cacheFile(other), 0o600);
		expect(
			ownerSignInCache({ scope: other, sealingKey: key }).unseal(),
		).toBeUndefined();
		expect(
			ownerSignInCache({ scope, sealingKey: sealingKey(4) }).unseal(),
		).toBeUndefined();
		expect(cache.unseal()).toEqual(entries);
	});

	it("returns undefined for a tampered, unknown, or unreadable file", () => {
		const scope = "ci\u0000synthetic-project";
		const cache = ownerSignInCache({ scope, sealingKey: sealingKey(5) });
		expect(cache.unseal()).toBeUndefined();
		cache.seal({ INFISICAL_TOKEN: SECRET });
		const file = cacheFile(scope);
		const original = readFileSync(file, "utf8");
		const tampered = original.replace(/[A-Za-z0-9_-]{40,}/u, (token) => {
			const chars = token.split("");
			const index = 10;
			const current = chars[index] ?? "A";
			chars[index] = current === "A" ? "B" : "A";
			return chars.join("");
		});
		writeFileSync(file, tampered);
		expect(cache.unseal()).toBeUndefined();
		writeFileSync(file, JSON.stringify({ v: 2, sealed: "A".repeat(40) }));
		expect(cache.unseal()).toBeUndefined();
		writeFileSync(file, "{");
		expect(cache.unseal()).toBeUndefined();
		writeFileSync(file, original);
		chmodSync(file, 0o644);
		expect(cache.unseal()).toBeUndefined();
		cache.seal({ INFISICAL_TOKEN: SECRET });
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(cache.unseal()).toEqual({ INFISICAL_TOKEN: SECRET });
	});

	it("rejects invalid scopes, keys, and entries before writing", () => {
		const scope = "ci\u0000synthetic-project";
		expect(() =>
			ownerSignInCache({ scope: "", sealingKey: sealingKey(6) }),
		).toThrow(/invalid scope/u);
		expect(() =>
			ownerSignInCache({
				scope: "s".repeat(4097),
				sealingKey: sealingKey(6),
			}),
		).toThrow(/invalid scope/u);
		expect(() =>
			ownerSignInCache({ scope, sealingKey: Buffer.alloc(31, 6) }),
		).toThrow(/32-byte key/u);
		const cache = ownerSignInCache({
			scope: "s".repeat(4096),
			sealingKey: Buffer.from("synthetic-owner-sign-in-cache-key!!"),
		});
		expect(() => cache.seal({ INFISICAL_TOKEN: "" })).toThrow(/invalid entry/u);
		expect(() =>
			cache.seal({ INFISICAL_TOKEN: `synthetic-${"a".repeat(8192)}` }),
		).toThrow(/invalid entry/u);
		const invalid: OwnerSignInEntries = {};
		Object.assign(invalid, { NOT_KEPT: "synthetic-secret-value" });
		let message = "";
		try {
			cache.seal(invalid);
		} catch (error) {
			message = error instanceof Error ? error.message : "";
		}
		expect(message).toMatch(/invalid entry/u);
		expect(message).not.toContain("synthetic-secret-value");
		expect(existsSync(join(state, "hobo"))).toBe(false);
	});

	it("stores a long synthetic value and falls back to the home state directory", () => {
		vi.stubEnv("XDG_STATE_HOME", "");
		const scope = "ci\u0000synthetic-home-project";
		const value = `synthetic-${"v".repeat(8000)}`;
		const cache = ownerSignInCache({ scope, sealingKey: sealingKey(7) });
		cache.seal({ BITWARDEN_ORG_KEY: value });
		const file = join(
			home,
			".local",
			"state",
			"hobo",
			"owner-write-guards",
			`${createHash("sha256").update(scope).digest("hex")}.sign-ins`,
		);
		expect(readFileSync(file, "utf8")).not.toContain(value);
		expect(cache.unseal()).toEqual({ BITWARDEN_ORG_KEY: value });
	});

	it("refuses other empty directories, metadata links, worktree pointers and bare repositories before writing", () => {
		const cache = ownerSignInCache({
			scope: "ci\u0000synthetic-project",
			sealingKey: sealingKey(7),
		});
		for (const kind of ["empty", "link", "pointer", "bare"]) {
			const root = join(home, kind);
			mkdirSync(root);
			const marker = join(root, ".git");
			if (kind === "empty") mkdirSync(marker, { mode: 0o555 });
			if (kind === "link") symlinkSync(join(root, "missing"), marker);
			if (kind === "pointer") writeFileSync(marker, "gitdir: ../repository");
			if (kind === "bare") {
				writeFileSync(join(root, "HEAD"), "ref: refs/heads/main\n");
				mkdirSync(join(root, "objects"));
				mkdirSync(join(root, "refs"));
			}
			const target = join(root, "state");
			vi.stubEnv("XDG_STATE_HOME", target);
			expect(() => cache.seal({ INFISICAL_TOKEN: SECRET })).toThrow(
				OwnerSignInCacheUnavailableError,
			);
			expect(existsSync(target)).toBe(false);
		}
	});
	it("refuses a symlink, a loose directory, and a state directory inside git", () => {
		const scope = "ci\u0000synthetic-project";
		const cache = ownerSignInCache({ scope, sealingKey: sealingKey(8) });
		const directory = join(state, "hobo", "owner-write-guards");
		const elsewhere = join(home, "elsewhere");
		mkdirSync(elsewhere, { mode: 0o700 });
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		const target = join(elsewhere, "target");
		writeFileSync(target, "untouched");
		symlinkSync(target, cacheFile(scope));
		expect(() => cache.seal({ INFISICAL_TOKEN: SECRET })).toThrow(
			OwnerSignInCacheUnavailableError,
		);
		expect(readFileSync(target, "utf8")).toBe("untouched");
		expect(lstatSync(cacheFile(scope)).isSymbolicLink()).toBe(true);
		cache.clear();
		expect(lstatSync(target).isFile()).toBe(true);
		expect(readFileSync(target, "utf8")).toBe("untouched");

		chmodSync(directory, 0o755);
		expect(() => cache.seal({ INFISICAL_TOKEN: SECRET })).toThrow(
			OwnerSignInCacheUnavailableError,
		);
		expect(() => cache.unseal()).toThrow(OwnerSignInCacheUnavailableError);

		const repo = join(home, "repo");
		mkdirSync(join(repo, ".git"), { recursive: true });
		writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
		vi.stubEnv("XDG_STATE_HOME", join(repo, "state"));
		expect(() =>
			ownerSignInCache({ scope, sealingKey: sealingKey(8) }).seal({
				INFISICAL_TOKEN: SECRET,
			}),
		).toThrow(OwnerSignInCacheUnavailableError);
		expect(existsSync(join(repo, "state"))).toBe(false);
	});
});

describe("owner-approved store selection", () => {
	const scope = "ci-device:project";
	const settings = {
		HOBO_SECRET_STORE: "infisical",
		INFISICAL_PROJECT_ID: "private-project",
	};
	const entries = { INFISICAL_TOKEN: SECRET };
	it("restores the choice and sign-in together, only in the matching scope and generation", () => {
		const open = () => ownerSignInCache({ scope, sealingKey: sealingKey(5) });
		open().sealSelection(entries, settings);
		expect(open().unsealSelection()).toEqual({ entries, settings });
		expect(open().unseal()).toBeUndefined();
		expect(
			ownerSignInCache({ scope, sealingKey: sealingKey(6) }).unsealSelection(),
		).toBeUndefined();
		expect(
			ownerSignInCache({
				scope: "cd-device:project",
				sealingKey: sealingKey(5),
			}).unsealSelection(),
		).toBeUndefined();
		const raw = readFileSync(cacheFile(scope), "utf8");
		for (const value of [
			SECRET,
			"private-project",
			"infisical",
			"INFISICAL_TOKEN",
		])
			expect(raw).not.toContain(value);
		open().clear();
		expect(open().unsealSelection()).toBeUndefined();
	});
	it("rejects mixed providers, extra fields and incomplete sign-ins before replacing the saved selection", () => {
		const cache = ownerSignInCache({ scope, sealingKey: sealingKey(5) });
		cache.sealSelection(entries, settings);
		expect(() =>
			cache.sealSelection(entries, { ...settings, OTHER: "hidden" }),
		).toThrow();
		expect(() =>
			cache.sealSelection(
				{ ...entries, BWS_ACCESS_TOKEN: OTHER_SECRET },
				settings,
			),
		).toThrow();
		expect(() =>
			cache.sealSelection(
				{},
				{ HOBO_SECRET_STORE: "bitwarden", BWS_SERVER: "us" },
			),
		).toThrow();
		expect(cache.unsealSelection()).toEqual({ entries, settings });
		cache.seal(entries);
		expect(cache.unsealSelection()).toBeUndefined();
	});
	it("restores the selected provider and its own reconnect data", () => {
		const cache = ownerSignInCache({ scope, sealingKey: sealingKey(5) });
		cache.sealSelection(
			{ BWS_ACCESS_TOKEN: SECRET },
			{
				HOBO_SECRET_STORE: "bitwarden",
				BWS_SERVER: "us",
				BWS_ORGANIZATION_ID: "test",
				BWS_PROJECT_ID: "test",
			},
		);
		expect(cache.unsealSelection()?.entries).toEqual({
			BWS_ACCESS_TOKEN: SECRET,
		});
		cache.sealSelection(
			{ OP_SERVICE_ACCOUNT_TOKEN: OTHER_SECRET },
			{ HOBO_SECRET_STORE: "1password", OP_VAULT_ID: "vault" },
		);
		expect(cache.unsealSelection()?.entries).toEqual({
			OP_SERVICE_ACCOUNT_TOKEN: OTHER_SECRET,
		});
	});

	it("keeps missing, rejected, and inaccessible selections distinct in strict mode", () => {
		const open = (key: number) =>
			ownerSignInCache({ scope, sealingKey: sealingKey(key) });
		const cache = open(5);
		const read = () => cache.unsealSelection({ strict: true });
		expect(read()).toBeUndefined();
		cache.sealSelection(entries, settings);
		expect(read()).toEqual({ entries, settings });
		expect(() => open(6).unsealSelection({ strict: true })).toThrow(
			OwnerSelectionInvalidError,
		);
		expect(read()).toEqual({ entries, settings });
		cache.seal(entries);
		expect(read).toThrow(OwnerSelectionInvalidError);
		const file = cacheFile(scope);
		writeFileSync(file, SECRET);
		expect(read).toThrow(
			expect.objectContaining({
				code: "HOBO_OWNER_SELECTION_INVALID",
				message: "The saved owner selection could not be verified.",
			}),
		);
		expect(cache.unsealSelection()).toBeUndefined();
		cache.clear();
		expect(read()).toBeUndefined();
		cache.sealSelection(entries, settings);
		chmodSync(file, 0o640);
		expect(read).toThrow(OwnerSelectionInvalidError);
		chmodSync(join(state, "hobo", "owner-write-guards"), 0o755);
		expect(read).toThrow(OwnerSignInCacheUnavailableError);
	});
	it("rejects scope identifiers that collapse to the same UTF-8 bytes", () => {
		const project = "synthetic-project\ud800";
		const ambiguous = `ci\u0000${project}`;
		expect(() => scopeForOwnerProject("ci", project)).toThrow(TypeError);
		expect(() => deriveOwnerSignInCacheKey(ambiguous)).toThrow(TypeError);
		expect(() =>
			ownerSignInCache({ scope: ambiguous, sealingKey: sealingKey(5) }),
		).toThrow(TypeError);
		expect(existsSync(state)).toBe(false);
	});
	it("rejects ambiguous Bitwarden modes without replacing an existing selection", () => {
		const cache = ownerSignInCache({ scope, sealingKey: sealingKey(5) });
		cache.sealSelection(entries, settings);
		const vault = {
			BW_CLIENTID: SECRET,
			BW_CLIENTSECRET: OTHER_SECRET,
			BITWARDEN_ORG_KEY: SECRET,
		};
		const manager = { BWS_ACCESS_TOKEN: OTHER_SECRET };
		const bitwarden = { HOBO_SECRET_STORE: "bitwarden", BWS_SERVER: "us" };
		for (const mode of ["vault", "secrets-manager"]) {
			expect(() =>
				cache.sealSelection(
					{ ...vault, ...manager },
					{ ...bitwarden, BITWARDEN_STORAGE: mode },
				),
			).toThrow(TypeError);
		}
		expect(() =>
			cache.sealSelection(manager, {
				...bitwarden,
				BITWARDEN_STORAGE: "unknown",
			}),
		).toThrow(TypeError);
		expect(cache.unsealSelection({ strict: true })).toEqual({
			entries,
			settings,
		});
		cache.sealSelection(vault, { ...bitwarden, BITWARDEN_STORAGE: "vault" });
		expect(cache.unsealSelection({ strict: true })?.entries).toEqual(vault);
	});
});
