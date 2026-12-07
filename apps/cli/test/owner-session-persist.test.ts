import { createHash } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import {
	deriveOwnerSignInCacheKey,
	type OwnerStore,
	scopeForOwnerProject,
} from "@hobo/ci";
import { createMemorySecretsPort } from "@hobo/identity-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { composeHoboMcp } from "../src/mcp-serve.js";
import type { OwnerSignIn } from "../src/owner-store-session.js";

const SECRET = "synthetic-kept-sign-in-token";

let state: string;
let home: string;

function canonical(cwd: string): string {
	const absolute = path.resolve(cwd);
	try {
		return realpathSync(absolute);
	} catch {
		return absolute;
	}
}

function signInsFile(scope: string): string {
	const name = createHash("sha256").update(scope).digest("hex");
	return path.join(state, "hobo", "owner-write-guards", `${name}.sign-ins`);
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
	if (left.byteLength !== right.byteLength) return false;
	let diff = 0;
	for (let index = 0; index < left.byteLength; index += 1)
		diff |= (left[index] ?? 0) ^ (right[index] ?? 0);
	return diff === 0;
}

function openedOwner(): OwnerStore {
	const port = createMemorySecretsPort({ id: "store:synthetic" });
	return {
		id: "infisical",
		chosen: true,
		missing: [],
		handOffSignIn: undefined,
		opened: {
			id: "infisical",
			port,
			reference: (name) => `owner://${name}`,
		},
		infisicalFolder: undefined,
		unopened: undefined,
		stage: async () => {
			throw new Error("the session never stages a page");
		},
	};
}

function signedIn(): OwnerSignIn {
	const owner = openedOwner();
	return async ({ vault }) => {
		vault.put("INFISICAL_TOKEN", SECRET);
		return { kind: "owner", owner };
	};
}

function server(signIn: OwnerSignIn = signedIn()) {
	return composeHoboMcp({
		output: new PassThrough(),
		projectDir: home,
		remote: true,
		ownerSignIn: signIn,
	});
}

beforeEach(() => {
	home = mkdtempSync(path.join(tmpdir(), "hobo-owner-persist-"));
	state = mkdtempSync(path.join(tmpdir(), "hobo-owner-state-"));
	vi.stubEnv("XDG_STATE_HOME", state);
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(home, { recursive: true, force: true });
	rmSync(state, { recursive: true, force: true });
});

describe("owner session sign-in persistence", () => {
	it("restores a sealed sign-in into the next server and keeps the value out of the file", async () => {
		const project = canonical(home);
		const scope = scopeForOwnerProject("cd", project);
		const first = server();
		const established = await first.sessions.establish(home, "cd");
		expect(established).toEqual({ status: "established", store: "Infisical" });
		expect(first.owner.vaultFor?.("cd", home).reveal("INFISICAL_TOKEN")).toBe(
			SECRET,
		);
		const sealed = readFileSync(signInsFile(scope), "utf8");
		expect(sealed).not.toContain(SECRET);
		expect(sealed).not.toContain("INFISICAL_TOKEN");
		const directory = path.join(state, "hobo", "owner-write-guards");
		for (const name of readdirSync(directory))
			expect(readFileSync(path.join(directory, name), "utf8")).not.toContain(
				SECRET,
			);
		const left = deriveOwnerSignInCacheKey(scope);
		const right = deriveOwnerSignInCacheKey(scope);
		try {
			expect(left.byteLength).toBe(32);
			expect(sameBytes(left, right)).toBe(true);
		} finally {
			left.fill(0);
			right.fill(0);
		}
		await first.close();

		const second = server(async () => {
			throw new Error("the restored session must not sign in again");
		});
		expect(second.owner.vaultFor?.("cd", home).reveal("INFISICAL_TOKEN")).toBe(
			SECRET,
		);
		expect(
			second.owner.vaultFor?.("ci", home).reveal("INFISICAL_TOKEN"),
		).toBeUndefined();
		await second.close();
	});

	it("drops the sealed sign-in when the selection changes or the session is invalidated", async () => {
		const project = canonical(home);
		const scope = scopeForOwnerProject("cd", project);
		const first = server();
		await first.sessions.establish(home, "cd");
		await first.close();

		const selected = server();
		expect(
			selected.owner.vaultFor?.("cd", home).reveal("INFISICAL_TOKEN"),
		).toBe(SECRET);
		const locator = selected.owner.storeSettingsFor?.("cd", home);
		locator?.onOwnerChoice?.();
		expect(
			selected.owner.vaultFor?.("cd", home).reveal("INFISICAL_TOKEN"),
		).toBeUndefined();
		expect(existsSync(signInsFile(scope))).toBe(false);
		await selected.close();

		const again = server();
		await again.sessions.establish(home, "cd");
		await again.close();
		expect(existsSync(signInsFile(scope))).toBe(true);
		const invalidated = server();
		expect(
			invalidated.owner.vaultFor?.("cd", home).reveal("INFISICAL_TOKEN"),
		).toBe(SECRET);
		invalidated.sessions.invalidate?.(home, "cd");
		await invalidated.close();
		const restored = server(async () => {
			throw new Error("an invalidated sign-in must not return");
		});
		expect(
			restored.owner.vaultFor?.("cd", home).reveal("INFISICAL_TOKEN"),
		).toBeUndefined();
		expect(existsSync(signInsFile(scope))).toBe(false);
		await restored.close();
	});

	it("does not seal a sign-in that did not establish", async () => {
		const project = canonical(home);
		const scope = scopeForOwnerProject("cd", project);
		const refused = server(async () => ({
			kind: "refused",
			code: "HOBO_OWNER_SIGN_IN",
			message: "the owner did not finish",
			remediation: [],
		}));
		const state = await refused.sessions.establish(home, "cd");
		expect(state.status).toBe("sign-in-needed");
		expect(existsSync(signInsFile(scope))).toBe(false);
		await refused.close();
	});
});
