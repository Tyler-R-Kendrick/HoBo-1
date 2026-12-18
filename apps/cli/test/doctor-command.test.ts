import { execFile } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

import { initBareMetalYard, yardConfigPath } from "../src/bare-metal-yard.js";
import { ensureEmbeddedBroker } from "../src/broker-runtime.js";
import { createComposedHoboCli } from "../src/cli.js";
import { createDoctorCommand } from "../src/doctor-command.js";

interface TestCommandContext {
	readonly cwd?: string;
	readonly projectDir?: string;
}

function runInput(
	emit: (m: string) => void,
	context: TestCommandContext = {},
	home?: string,
) {
	return {
		// SAFETY: assertion required at this I/O or test boundary.
		context: context as never,
		// SAFETY: assertion required at this I/O or test boundary.
		flags: { home } as never,
		// SAFETY: assertion required at this I/O or test boundary.
		args: [] as readonly string[],
		verb: "doctor",
		emitProgress: emit,
	};
}

afterEach(() => vi.unstubAllEnvs());

describe("createDoctorCommand", () => {
	it("reports automatic first-run setup without creating local state", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "hobo-doctor-fresh-"));
		try {
			const home = join(cwd, "home");
			const bin = fileURLToPath(
				new URL("../dist/bin/hobo.js", import.meta.url),
			);
			const result = await promisify(execFile)(
				process.execPath,
				[bin, "doctor", "--json"],
				{
					cwd,
					env: { PATH: process.env.PATH, HOME: cwd, HOBO_HOME: home },
					timeout: 120_000,
				},
			);
			expect(JSON.parse(result.stdout)).toMatchObject({
				ok: true,
				message: expect.stringContaining("hobo up"),
				data: {
					localHosting: {
						status: "automatic",
						configPath: yardConfigPath(home),
						config: null,
						broker: null,
						hosts: [{ kind: "local", toolsReady: true }],
					},
				},
			});
			expect(existsSync(home)).toBe(false);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	}, 180_000);

	it("uses the requested home for local runtime, broker and station diagnostics", async () => {
		const home = mkdtempSync(join(tmpdir(), "hobo-doctor-local-"));
		try {
			const { config } = initBareMetalYard({
				hoboHome: home,
				defaultPort: 4100,
			});
			const { state, pins } = await ensureEmbeddedBroker({ hoboHome: home });
			const result = await createDoctorCommand({
				env: { HOBO_HOME: join(home, "other") },
			}).run(runInput(() => {}, { cwd: home }, home));
			expect(result.data).toMatchObject({
				localHosting: {
					status: "ready",
					config,
					componentHost: "local",
					broker: state,
				},
				station: { present: true, stationId: pins.stationId },
			});
			expect(result.message).toContain("component host local");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	it("identifies an uninstalled component host without installing tools", async () => {
		const home = mkdtempSync(join(tmpdir(), "hobo-doctor-runtime-"));
		try {
			initBareMetalYard({ hoboHome: home, componentHost: "wasm" });
			const result = await createDoctorCommand({
				env: { HOBO_HOME: home },
			}).run(runInput(() => {}, { cwd: home }));
			expect(result.data).toMatchObject({
				localHosting: { status: "host_not_ready", componentHost: "wasm" },
			});
			expect(result.remediation).toContainEqual(
				expect.stringContaining("hobo add runtime-wasm"),
			);
			expect(existsSync(join(home, "tools"))).toBe(false);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	it("preserves malformed local configuration and keeps its contents out of diagnostics", async () => {
		const home = mkdtempSync(join(tmpdir(), "hobo-doctor-invalid-"));
		try {
			const invalid = "sensitive invalid config";
			writeFileSync(yardConfigPath(home), invalid);
			const result = await createDoctorCommand({
				env: { HOBO_HOME: home },
			}).run(runInput(() => {}, { cwd: home }));
			expect(result.data).toMatchObject({
				localHosting: { status: "invalid_config" },
				backend: "in-memory",
			});
			expect(result.remediation).toContainEqual(
				expect.stringContaining("yard.json"),
			);
			expect(JSON.stringify(result)).not.toContain(invalid);
			expect(readFileSync(yardConfigPath(home), "utf8")).toBe(invalid);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	it("does not report ambient provider tokens as usable deployment credentials", async () => {
		const home = mkdtempSync(join(tmpdir(), "hobo-doctor-ambient-"));
		try {
			vi.stubEnv("HOBO_HOME", home);
			vi.stubEnv("HOBO_CREDENTIALS", undefined);
			vi.stubEnv("HOBO_OPENSESAME_CHILD", undefined);
			vi.stubEnv("CLOUDFLARE_API_TOKEN", undefined);
			vi.stubEnv("VERCEL_TOKEN", "ambient-test-token");
			const result = await createDoctorCommand().run(runInput(() => {}));
			expect(result).toMatchObject({
				status: "in-memory",
				data: { backend: "in-memory", live: false },
			});
			expect(result.remediation).toContain(
				"Configure an approved Vercel credential source; plain VERCEL_TOKEN in the process environment is ignored.",
			);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	it("reports a live Cloudflare target", async () => {
		const progress: string[] = [];
		const command = createDoctorCommand({
			env: { CLOUDFLARE_API_TOKEN: "cf", CLOUDFLARE_ACCOUNT_ID: "acct" },
		});

		const result = await command.run(runInput((m) => progress.push(m)));

		expect(result.ok).toBe(true);
		expect(result.status).toBe("live");
		expect(result.code).toBe("HOBO_DEPLOY_LIVE");
		expect(result.data).toMatchObject({
			command: "doctor",
			backend: "cloudflare",
			live: true,
			identityMigration: {
				continuousDefault: true,
				bindleConfigRequired: false,
				dualFixtures: { dualOracleOk: true },
				canMigrate: { ok: true, dimension: "can-migrate" },
			},
			trails: {
				identityContinuous: {
					bindleConfigRequired: false,
					canTrailOk: true,
					handsOff: true,
				},
				canTrailDimension: "can-trail",
			},
			messaging: {
				daprOptional: true,
				defaultRuntime: "in-process-wasm",
				adr: "ADR-0138",
			},
		});
		expect(progress).toEqual([result.message]);
	});

	it("reports a live Vercel target when only VERCEL_TOKEN is set", async () => {
		const command = createDoctorCommand({ env: { VERCEL_TOKEN: "vc" } });

		const result = await command.run(runInput(() => {}));

		expect(result.status).toBe("live");
		expect(result.data).toMatchObject({
			backend: "vercel",
			live: true,
			identityMigration: {
				continuousDefault: true,
				bindleConfigRequired: false,
			},
		});
	});

	it("reports the in-memory fallback and how to activate each real backend", async () => {
		const command = createDoctorCommand({ env: {} });

		const result = await command.run(runInput(() => {}));

		expect(result.ok).toBe(true);
		expect(result.status).toBe("in-memory");
		expect(result.code).toBe("HOBO_DEPLOY_MOCKED");
		expect(result.remediation).toEqual(
			expect.arrayContaining([
				"Configure an approved Vercel credential source; plain VERCEL_TOKEN in the process environment is ignored.",
				"Configure an approved Cloudflare credential source; plain CLOUDFLARE_API_TOKEN in the process environment is ignored. Set CLOUDFLARE_ACCOUNT_ID for cloudflare.",
			]),
		);
		expect(result.data).toMatchObject({
			backend: "in-memory",
			live: false,
			identityMigration: {
				continuousDefault: true,
				bindleConfigRequired: false,
				dualFixtures: { dualOracleOk: true },
			},
			trails: {
				identityContinuous: { bindleConfigRequired: false, handsOff: true },
			},
		});
	});

	it("reports no code-harness section, since hobo-code is not part of main", async () => {
		// `toMatchObject` above ignores extra keys, so it cannot see a
		// section coming back. Assert the key is absent outright.
		const result = await createDoctorCommand({ env: {} }).run(
			runInput(() => {}),
		);

		expect(result.data).not.toHaveProperty("codeHarness");
		for (const line of result.remediation ?? []) {
			expect(line).not.toMatch(/hobo-code|code harness/iu);
		}
	});

	it("prints no codeHarness key from `hobo doctor --json`", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "hobo-doctor-json-"));
		try {
			const result = await createComposedHoboCli().run(["doctor", "--json"], {
				cwd,
			});
			const envelope: { readonly data?: object } = JSON.parse(result.stdout);

			expect(envelope.data).toBeDefined();
			expect(envelope.data).not.toHaveProperty("codeHarness");
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("names the single missing Cloudflare var when only one of the pair is set", async () => {
		const command = createDoctorCommand({
			env: { CLOUDFLARE_API_TOKEN: "cf" },
		});

		const result = await command.run(runInput(() => {}));

		expect(result.status).toBe("in-memory");
		expect(result.remediation).toContain(
			"Set CLOUDFLARE_ACCOUNT_ID to deploy for real via cloudflare.",
		);
	});
	it("reports the project toolchain and carries its remediation", async () => {
		const projectDir = mkdtempSync(join(tmpdir(), "hobo-doctor-toolchain-"));
		try {
			const seen: string[] = [];
			const command = createDoctorCommand({
				env: { VERCEL_TOKEN: "vc" },
				toolchain: (dir) => {
					seen.push(dir);
					return {
						report: {
							applicable: true,
							projectDir: dir,
							versions: [
								{
									tool: "pnpm",
									version: "10.33.4",
									source: "mise.toml",
									installed: "10.32.0",
									matches: false,
								},
							],
							doctors: [],
						},
						remediation: [
							"pnpm 10.32.0 does not match 10.33.4 pinned in mise.toml. Run `mise install`.",
						],
					};
				},
			});
			const result = await command.run(
				runInput(() => {}, { cwd: projectDir, projectDir }),
			);
			expect(seen).toEqual([projectDir]);
			expect(result.data).toMatchObject({
				toolchain: { applicable: true, projectDir },
			});
			expect(result.remediation).toContain(
				"pnpm 10.32.0 does not match 10.33.4 pinned in mise.toml. Run `mise install`.",
			);
		} finally {
			rmSync(projectDir, { recursive: true, force: true });
		}
	});
});
