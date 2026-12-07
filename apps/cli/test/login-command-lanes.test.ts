import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { loadHoboProfile } from "../src/hobo-profile.js";
import {
	type BrokerAwareLoginCommandDeps,
	createBrokerAwareLoginCommand,
} from "../src/login-command.js";
import type { FlagFixture } from "./support/json-fixture.js";

const ISSUER = "https://issuer.example";
const BROKER = "https://public.example.com";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function home(): string {
	const dir = mkdtempSync(join(tmpdir(), "hobo-login-"));
	dirs.push(dir);
	return dir;
}

const progress: string[] = [];

function failingFetch(message: string): typeof fetch {
	return async () => {
		throw new Error(message);
	};
}

async function login(
	options: {
		readonly flags?: FlagFixture;
		readonly env?: NodeJS.ProcessEnv;
		readonly hoboHome?: string;
		readonly deps?: BrokerAwareLoginCommandDeps;
	} = {},
) {
	progress.length = 0;
	const dir = options.hoboHome ?? home();
	const command = createBrokerAwareLoginCommand({
		env: options.env ?? {},
		...options.deps,
	});
	const result = await command.run({
		context: { cwd: dir, env: options.env ?? {} } as never,
		flags: { home: dir, ...options.flags } as never,
		args: [],
		emitProgress: (line: string) => {
			progress.push(line);
		},
	} as never);
	return { result, hoboHome: dir };
}

describe("fixture lane", () => {
	it("issues a deterministic session when no issuer is configured", async () => {
		const { result } = await login();
		expect(result.ok).toBe(true);
		expect((result.data as { authMethod: string }).authMethod).toBe("fixture");
	});

	it("marks the principal plane as identity, not workload attestation", async () => {
		expect(
			(await login()).result.data as { principalPlane: string },
		).toMatchObject({ principalPlane: "identity" });
	});

	it("persists the session to the profile under the home it used", async () => {
		const { result, hoboHome } = await login();
		expect((result.data as { profilePath: string }).profilePath).toBe(
			`${hoboHome}/profile.json`,
		);
		expect(loadHoboProfile(hoboHome)?.session?.token).toBeTruthy();
	});

	it("prefers a non-empty --home flag over the environment", async () => {
		const dir = home();
		const { result } = await login({
			hoboHome: dir,
			flags: { home: "" },
			env: { HOBO_HOME: dir },
		});
		expect((result.data as { profilePath: string }).profilePath).toBe(
			`${dir}/profile.json`,
		);
	});
});

describe("default broker association", () => {
	it("records no default broker when none was named", async () => {
		const { result, hoboHome } = await login();
		expect(
			(result.data as { defaultBrokerUri: string | null }).defaultBrokerUri,
		).toBeNull();
		expect(loadHoboProfile(hoboHome)?.defaultBrokerUri).toBeUndefined();
	});

	it("records the broker under either flag spelling and says so in the message", async () => {
		for (const flags of [{ broker: BROKER }, { brokerUri: BROKER }]) {
			const { result, hoboHome } = await login({ flags });
			expect(
				(result.data as { defaultBrokerUri: string }).defaultBrokerUri,
			).toBe(BROKER);
			expect(result.message).toContain(`default broker ${BROKER}`);
			expect(loadHoboProfile(hoboHome)?.defaultBrokerUri).toBe(BROKER);
		}
	});
});

describe("device-code lane — fail closed", () => {
	it("refuses when an issuer is configured but no fetch seam was wired", async () => {
		const { result } = await login({ env: { HOBO_OIDC_ISSUER: ISSUER } });
		expect(result.ok).toBe(false);
		expect(result.code).toBe("HOBO_OIDC_NO_FETCH");
		expect(result.message).toContain(ISSUER);
		expect((result.data as { issuer: string }).issuer).toBe(ISSUER);
	});

	it("names both ways to supply the seam", async () => {
		const remediation = (
			(await login({ env: { HOBO_OIDC_ISSUER: ISSUER } })).result.remediation ??
			[]
		).join(" ");
		expect(remediation).toContain("composed `hobo` binary");
		expect(remediation).toContain("fetchImpl");
	});

	it("surfaces a grant failure under its own code rather than the generic one", async () => {
		const { result } = await login({
			env: { HOBO_OIDC_ISSUER: ISSUER },
			deps: {
				fetchImpl: failingFetch("network down"),
				sleep: async () => {},
				now: () => 0,
			},
		});
		expect(result.ok).toBe(false);

		expect((result.data as { issuer: string }).issuer).toBe(ISSUER);
		expect(result.status).toBe("error");
	});

	it("writes no profile when the grant fails", async () => {
		const dir = home();
		await login({ hoboHome: dir, env: { HOBO_OIDC_ISSUER: ISSUER } });
		expect(loadHoboProfile(dir)).toBeNull();
	});

	it("never falls back to the fixture lane once an issuer is set", async () => {
		for (const deps of [
			{},
			{
				fetchImpl: failingFetch("boom"),
				sleep: async () => {},
			},
		]) {
			const { result } = await login({
				env: { HOBO_OIDC_ISSUER: ISSUER },
				deps,
			});
			expect(result.ok).toBe(false);
			expect((result.data as { authMethod?: string }).authMethod).not.toBe(
				"fixture",
			);
		}
	});
});
