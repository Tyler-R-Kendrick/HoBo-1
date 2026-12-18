import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHoboCli } from "@hobo/commands";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCiCommand } from "../src/ci-command.js";
import { parseJsonObject } from "../src/json.js";
import { OWNER_HANDOFF_SPECS } from "../src/mcp-owner-channel.js";

const args = ["ci", "connect", "agent37", "--json"];
const fixturePolicy = {
	accountId: "acme",
	tenantId: "acme",
	pool: { label: "hobo", os: "linux", architecture: "x64" },
	providers: [
		{
			id: "github-hosted",
			kind: "github",
			connectionRef: "github",
			runsOn: "ubuntu-24.04",
		},
	],
	budget: {
		scope: "ci-account",
		currency: "USD",
		limitMicros: 2_000_000,
		period: "manual",
		timeZone: "UTC",
	},
	routing: {
		strategy: "min-cost",
		noEligibleProvider: "queue",
		unknownAllocation: "zero",
	},
	thresholds: [],
};
const fixtureEnvironment = {
	relayOrigin: "https://ci.example.com",
	policy: fixturePolicy,
};
const fixtureConfig = {
	defaultEnvironment: "ci",
	environments: {
		ci: fixtureEnvironment,
		preview: {
			...fixtureEnvironment,
			relayOrigin: "https://preview-ci.example.com",
		},
	},
};
const original = JSON.stringify(fixtureConfig);

describe("hobo ci connect agent37", () => {
	let cwd: string;
	let path: string;

	beforeEach(async () => {
		cwd = await mkdtemp(join(tmpdir(), "hobo-ci-agent37-"));
		await mkdir(join(cwd, ".hobo"));
		path = join(cwd, ".hobo", "ci.json");
		await writeFile(path, original);
	});

	afterEach(async () => rm(cwd, { recursive: true, force: true }));

	function command(deps: Parameters<typeof createCiCommand>[0] = {}) {
		return createHoboCli({
			commands: { ci: createCiCommand({ git: async () => cwd, ...deps }) },
		});
	}

	it("previews a disabled pool without opening the owner store", async () => {
		const ownerFor = vi.fn();
		const ownerEntries = vi.fn();
		const result = await command({ ownerFor, ownerEntries }).run(
			[...args, "--dry-run"],
			{ cwd },
		);
		expect(result.exitCode, result.stdout).toBe(0);
		expect(parseJsonObject(result.stdout)).toMatchObject({
			data: {
				credentialRef: "owner://AGENT37_API_KEY",
				provider: { enabled: false, kind: "agent37" },
			},
		});
		expect(await readFile(path, "utf8")).toBe(original);
		expect(ownerFor).not.toHaveBeenCalled();
		expect(ownerEntries).not.toHaveBeenCalled();
	});

	it("collects settings, captures privately, and preserves the other environment", async () => {
		const key = randomUUID();
		const askForm = vi.fn(async () => ({
			action: "accept",
			content: { region: "eu", maxBoxes: 2, monthlyBudgetUsd: 1.25 },
		}));
		const openUrl = vi.fn(async () => {});
		const captureSecret = vi.fn(async () => key);
		const write = vi.fn(async () => {});
		const cli = command({
			ownerFor: () => ({
				askForm,
				privateCaptureAllowed: true,
				openUrl,
				captureSecret,
			}),
			ownerEntries: () => ({ read: async () => undefined, write }),
		});
		const result = await cli.run([...args, "--environment", "preview"], {
			cwd,
		});
		expect(result.exitCode, result.stdout).toBe(0);
		const updated = await readFile(path, "utf8");
		expect(updated).not.toContain(key);
		expect(result.stdout).not.toContain(key);
		expect(result.stderr).not.toContain(key);
		expect(parseJsonObject(updated)).toMatchObject({
			environments: {
				ci: fixtureEnvironment,
				preview: {
					policy: {
						providers: [
							fixturePolicy.providers[0],
							{
								kind: "agent37",
								enabled: false,
								pool: {
									region: "eu",
									maxBoxes: 2,
									budget: { limitMicros: 1_250_000 },
								},
							},
						],
					},
				},
			},
		});
		expect(askForm).toHaveBeenCalledOnce();
		expect(openUrl).toHaveBeenCalledOnce();
		expect(captureSecret).toHaveBeenCalledOnce();
		expect(write).toHaveBeenCalledExactlyOnceWith("AGENT37_API_KEY", key);
		expect(OWNER_HANDOFF_SPECS).toContainEqual(
			expect.objectContaining({ name: "AGENT37_API_KEY", target: "handoff" }),
		);
		const repeat = await cli.run(
			[...args, "--environment", "preview", "--dry-run"],
			{ cwd },
		);
		expect(repeat.exitCode).toBe(0);
		expect(repeat.stdout).toContain("already has an Agent37 pool");
		expect(await readFile(path, "utf8")).toBe(updated);
	});

	it("leaves the configuration intact when the owner key is unavailable", async () => {
		const result = await command().run(args, { cwd });
		expect(result.exitCode).not.toBe(0);
		expect(result.stdout).toContain("HOBO_CI_AGENT37_CREDENTIAL_REQUIRED");
		expect(await readFile(path, "utf8")).toBe(original);
	});

	it("validates custom pool settings before opening the owner store", async () => {
		const invalid = join(cwd, "pool.json");
		await writeFile(invalid, JSON.stringify({ region: "eu", type: "default" }));
		const read = vi.fn(async () => undefined);
		const result = await command({
			ownerEntries: () => ({ read, write: async () => {} }),
		}).run([...args, "--pool-settings", invalid], { cwd });
		expect(result.exitCode).not.toBe(0);
		expect(result.stdout).toContain("HOBO_CI_AGENT37_SETTINGS_INVALID");
		expect(read).not.toHaveBeenCalled();
		expect(await readFile(path, "utf8")).toBe(original);
	});
});
