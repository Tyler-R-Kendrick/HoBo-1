import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
	defaultHoboHome,
	ensureWasmtimeBinary,
	PINNED_WASMTIME_VERSION,
	WASMTIME_ARCHIVES,
	type WasmtimeArchives,
} from "../src/sandbox.js";
import setup, { TEST_TOOLS_HOME_ENV } from "./wasmtime-global-setup.js";

const dirs: string[] = [];

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
	const dir = mkdtempSync(join(tmpdir(), "hobo-wasmtime-"));
	dirs.push(dir);
	return dir;
}

function fakeWasmtime(
	path: string,
	options: { version?: string; broken?: boolean; silent?: boolean } = {},
): string {
	const body = options.broken
		? "process.exit(1);"
		: options.silent
			? "process.exit(0);"
			: `process.stdout.write("wasmtime ${options.version ?? PINNED_WASMTIME_VERSION} (abc123)\\n");`;
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
	chmodSync(path, 0o755);
	return path;
}

const toolsPath = (home: string) => join(home, "tools", "wasmtime");

describe("shared Wasmtime setup", () => {
	function startWithoutSandbox(binary?: string) {
		const cwd = join(scratch(), "test");
		mkdirSync(cwd);
		copyFileSync(
			new URL("./wasmtime-global-setup.ts", import.meta.url),
			join(cwd, "setup.ts"),
		);
		const result = spawnSync(
			process.execPath,
			[
				"--input-type=module",
				"--eval",
				'import setup from "./setup.ts"; await setup(); process.stdout.write(process.env.HOBO_WASMTIME_BIN ?? "");',
			],
			{
				cwd,
				encoding: "utf8",
				env: { ...process.env, HOBO_WASMTIME_BIN: binary },
				timeout: 10_000,
			},
		);
		expect(result.status, result.stderr).toBe(0);
		return result;
	}

	it("lets unrelated suites start before the sandbox dependencies are built", () => {
		const result = startWithoutSandbox();
		expect(result.stderr).toContain("warm cache unavailable");
		expect(result.stdout).toBe("");
	});

	it("uses the configured binary without loading the sandbox", () => {
		const result = startWithoutSandbox("/configured/wasmtime");
		expect(result.stderr).not.toContain("warm cache unavailable");
		expect(result.stdout).toBe("/configured/wasmtime");
	});

	it("shares the resolved binary when the sandbox is available", async () => {
		const home = scratch();
		const binary = fakeWasmtime(toolsPath(home));
		vi.stubEnv(TEST_TOOLS_HOME_ENV, home);
		vi.stubEnv("HOBO_WASMTIME_BIN", undefined);
		await setup();
		expect(process.env.HOBO_WASMTIME_BIN).toBe(binary);
	});
});

async function withEmptyPath<T>(run: () => Promise<T> | T): Promise<T> {
	const saved = process.env.PATH;
	process.env.PATH = `${scratch()}:${dirname(process.execPath)}`;
	try {
		return await run();
	} finally {
		if (saved === undefined) delete process.env.PATH;
		else process.env.PATH = saved;
	}
}

describe("the pinned floor", () => {
	it("is an exact three-part version", () => {
		expect(PINNED_WASMTIME_VERSION).toMatch(/^\d+\.\d+\.\d+$/u);
	});
});

const EMPTY_ARCHIVES: WasmtimeArchives = Object.fromEntries(
	Object.entries(WASMTIME_ARCHIVES).map(([triple, archive]) => [
		triple,
		{ name: archive.name, sha256: createHash("sha256").digest("hex") },
	]),
);

describe("download staging", () => {
	it
		.skipIf(process.platform !== "linux" && process.platform !== "darwin")
		.each(["download", "digest", "extract", "install", "success"] as const)(
		"removes temporary files after %s",
		async (failure) => {
			const root = scratch();
			const staging = join(root, "staging");
			const commands = join(root, "commands");
			mkdirSync(staging);
			mkdirSync(commands);
			const command = (name: string, script: string) =>
				writeFileSync(join(commands, name), `#!/bin/sh\n${script}\n`, {
					mode: 0o755,
				});
			vi.stubGlobal("fetch", async () =>
				failure === "download"
					? new Response(null, { status: 404 })
					: new Response(""),
			);
			command(
				"tar",
				failure === "extract"
					? "exit 1"
					: `archive=\${2##*/}; name=\${archive%.tar.xz}; mkdir -p "$4/$name"; printf '#!/bin/sh\\necho wasmtime ${PINNED_WASMTIME_VERSION}\\n' > "$4/$name/wasmtime"`,
			);
			const home = join(root, "home");
			if (failure === "install") writeFileSync(home, "file");
			const oldPath = process.env.PATH;
			const oldTmp = process.env.TMPDIR;
			process.env.PATH = `${commands}:${oldPath ?? ""}`;
			process.env.TMPDIR = staging;
			try {
				const result = ensureWasmtimeBinary({
					hoboHome: home,
					env: {},
					download: true,
					archives: failure === "digest" ? WASMTIME_ARCHIVES : EMPTY_ARCHIVES,
				});
				if (failure === "success")
					await expect(result).resolves.toMatchObject({
						source: "downloaded",
						binPath: toolsPath(home),
						version: PINNED_WASMTIME_VERSION,
					});
				else
					await expect(result).rejects.toThrow(
						failure === "download"
							? /failed to download/u
							: failure === "digest"
								? /sha256 digest mismatch/u
								: failure === "extract"
									? /failed to extract/u
									: /cannot use a HoBo home: cannot create/u,
					);
				expect(readdirSync(staging)).toEqual([]);
			} finally {
				if (oldPath === undefined) delete process.env.PATH;
				else process.env.PATH = oldPath;
				if (oldTmp === undefined) delete process.env.TMPDIR;
				else process.env.TMPDIR = oldTmp;
			}
		},
	);
});

describe("defaultHoboHome", () => {
	it("honours an explicit HOBO_HOME", () => {
		expect(defaultHoboHome({ HOBO_HOME: "/custom/hobo" })).toBe("/custom/hobo");
	});

	it("falls back to a stable path when none is set", () => {
		const home = defaultHoboHome({});
		expect(home).toEqual(expect.any(String));
		expect(home.length).toBeGreaterThan(0);
		expect(defaultHoboHome({})).toBe(home);
	});
});

describe("an explicitly supplied binary", () => {
	it("needs no HoBo home", async () => {
		const binPath = fakeWasmtime(join(scratch(), "wasmtime"));
		for (const options of [
			{ binPath, env: { HOBO_HOME: "relative" } },
			{ env: { HOBO_HOME: "relative", HOBO_WASMTIME_BIN: binPath } },
		]) {
			const resolved = await ensureWasmtimeBinary({
				...options,
				download: false,
			});
			expect(resolved).toMatchObject({ binPath, source: "env" });
		}
	});

	it("is used when it meets the floor", async () => {
		const binPath = fakeWasmtime(join(scratch(), "wasmtime"));
		const resolved = await ensureWasmtimeBinary({
			binPath,
			env: {},
			download: false,
		});
		expect(resolved.binPath).toBe(binPath);
		expect(resolved.source).toBe("env");
		expect(resolved.version).toBe(PINNED_WASMTIME_VERSION);
	});

	it("is refused rather than substituted when it is below the floor", async () => {
		const binPath = fakeWasmtime(join(scratch(), "wasmtime"), {
			version: "1.0.0",
		});
		await expect(
			ensureWasmtimeBinary({ binPath, env: {}, download: false }),
		).rejects.toThrow(new RegExp(`below ${PINNED_WASMTIME_VERSION}`, "u"));
	});

	it("is refused when it does not exist", async () => {
		await expect(
			ensureWasmtimeBinary({
				binPath: join(scratch(), "absent"),
				env: {},
				download: false,
			}),
		).rejects.toThrow(/missing or below/u);
	});

	it("names the path it refused", async () => {
		const binPath = fakeWasmtime(join(scratch(), "wasmtime"), {
			version: "1.0.0",
		});
		await expect(
			ensureWasmtimeBinary({ binPath, env: {}, download: false }),
		).rejects.toThrow(new RegExp(binPath.replace(/[/.]/gu, "."), "u"));
	});
});

describe("resolution order", () => {
	it("prefers HOBO_WASMTIME_BIN over the managed copy", async () => {
		const home = scratch();
		const explicit = fakeWasmtime(join(scratch(), "wasmtime"), {
			version: "99.0.0",
		});
		fakeWasmtime(toolsPath(home));
		const resolved = await ensureWasmtimeBinary({
			hoboHome: home,
			env: { HOBO_WASMTIME_BIN: explicit },
			download: false,
		});
		expect(resolved.source).toBe("env");
		expect(resolved.version).toBe("99.0.0");
	});

	it("falls past an environment binary below the floor", async () => {
		const home = scratch();
		fakeWasmtime(toolsPath(home));
		const resolved = await ensureWasmtimeBinary({
			hoboHome: home,
			env: {
				HOBO_WASMTIME_BIN: fakeWasmtime(join(scratch(), "wasmtime"), {
					version: "1.0.0",
				}),
			},
			download: false,
		});
		expect(resolved.source).toBe("tools");
	});

	it("ignores an empty HOBO_WASMTIME_BIN", async () => {
		const home = scratch();
		fakeWasmtime(toolsPath(home));
		const resolved = await ensureWasmtimeBinary({
			hoboHome: home,
			env: { HOBO_WASMTIME_BIN: "" },
			download: false,
		});
		expect(resolved.source).toBe("tools");
	});

	it("prefers the managed copy over PATH", async () => {
		const home = scratch();
		fakeWasmtime(toolsPath(home));
		const resolved = await ensureWasmtimeBinary({
			hoboHome: home,
			env: {},
			download: false,
		});
		expect(resolved.source).toBe("tools");
		expect(resolved.binPath).toBe(toolsPath(home));
	});

	it("falls past a managed copy that is below the floor", async () => {
		await withEmptyPath(async () => {
			const home = scratch();
			fakeWasmtime(toolsPath(home), { version: "1.0.0" });
			await expect(
				ensureWasmtimeBinary({ hoboHome: home, env: {}, download: false }),
			).rejects.toThrow(/not found/u);
		});
	});

	it("reports diagnostics and the binary override when downloads are off", async () => {
		await withEmptyPath(async () => {
			try {
				await ensureWasmtimeBinary({
					hoboHome: scratch(),
					env: {},
					download: false,
				});
				expect.unreachable("a missing wasmtime must be refused");
			} catch (error) {
				const message = (error as Error).message;
				expect(message).toContain(PINNED_WASMTIME_VERSION);
				expect(message).toContain("hobo doctor");
				expect(message).toContain("HOBO_WASMTIME_BIN");
			}
		});
	});
});

describe("the version probe", () => {
	it("reads a version out of wasmtime's banner", async () => {
		const resolved = await ensureWasmtimeBinary({
			binPath: fakeWasmtime(join(scratch(), "wasmtime"), {
				version: "46.0.1",
			}),
			env: {},
			download: false,
		});
		expect(resolved.version).toBe("46.0.1");
	});

	it("treats a binary that prints no version as absent", async () => {
		await expect(
			ensureWasmtimeBinary({
				binPath: fakeWasmtime(join(scratch(), "wasmtime"), { silent: true }),
				env: {},
				download: false,
			}),
		).rejects.toThrow(/missing or below/u);
	});

	it("treats a binary that exits non-zero as absent", async () => {
		await expect(
			ensureWasmtimeBinary({
				binPath: fakeWasmtime(join(scratch(), "wasmtime"), { broken: true }),
				env: {},
				download: false,
			}),
		).rejects.toThrow(/missing or below/u);
	});
});

describe("the version floor comparison", () => {
	async function accepts(version: string): Promise<boolean> {
		try {
			await ensureWasmtimeBinary({
				binPath: fakeWasmtime(join(scratch(), "wasmtime"), { version }),
				env: {},
				download: false,
			});
			return true;
		} catch {
			return false;
		}
	}

	it("accepts the pinned version exactly", async () => {
		expect(await accepts(PINNED_WASMTIME_VERSION)).toBe(true);
	});

	it("accepts a higher major version", async () => {
		expect(await accepts("999.0.0")).toBe(true);
	});

	it("rejects a lower major version", async () => {
		expect(await accepts("1.0.0")).toBe(false);
	});

	it("compares numerically, not lexically", async () => {
		const [major = "0"] = PINNED_WASMTIME_VERSION.split(".");
		const lowerButLexicallyGreater = `${Number(major) - 37}.0.0`;
		expect(await accepts(lowerButLexicallyGreater)).toBe(false);
	});

	it("compares the minor and patch parts when the major matches", async () => {
		const [major = "0", minor = "0", patch = "0"] =
			PINNED_WASMTIME_VERSION.split(".");
		expect(await accepts(`${major}.${Number(minor) + 1}.0`)).toBe(true);
		expect(await accepts(`${major}.${minor}.${Number(patch) + 1}`)).toBe(true);
		if (Number(patch) > 0) {
			expect(await accepts(`${major}.${minor}.${Number(patch) - 1}`)).toBe(
				false,
			);
		}
	});

	it("rejects a two-part version before the floor comparison sees it", async () => {
		const [major = "0"] = PINNED_WASMTIME_VERSION.split(".");
		expect(await accepts(`${Number(major) + 1}.0`)).toBe(false);
	});
});
