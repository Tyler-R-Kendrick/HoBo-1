import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
	ensureWasmtimeBinary,
	PINNED_WASMTIME_VERSION,
	WASMTIME_ARCHIVES,
	type WasmtimeArchives,
} from "../src/sandbox.js";

const dirs: string[] = [];
afterEach(() => {
	vi.unstubAllGlobals();
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
	const dir = mkdtempSync(join(tmpdir(), "hobo-wasmtime-dl-"));
	dirs.push(dir);
	return dir;
}

function script(path: string, body: string): string {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
	chmodSync(path, 0o755);
	return path;
}

const WASMTIME_BODY = `process.stdout.write("wasmtime ${PINNED_WASMTIME_VERSION} (abc123)\\n");`;

const ARCHIVE_BYTES = "archive-bytes";

const TRUSTED_TEST_ARCHIVES: WasmtimeArchives = Object.fromEntries(
	Object.entries(WASMTIME_ARCHIVES).map(([triple, archive]) => [
		triple,
		{
			name: archive.name,
			sha256: createHash("sha256").update(ARCHIVE_BYTES).digest("hex"),
		},
	]),
);

function fakeFetch(options: { fails?: boolean } = {}): void {
	vi.stubGlobal("fetch", async () => {
		if (options.fails) throw new Error("could not resolve host");
		return new Response(ARCHIVE_BYTES);
	});
}

function fakeTar(
	dir: string,
	options: {
		fails?: boolean;
		omitBinary?: boolean;
		brokenBinary?: boolean;
	} = {},
): void {
	if (options.fails) {
		script(
			join(dir, "tar"),
			`process.stderr.write("unexpected EOF\\n");process.exit(2);`,
		);
		return;
	}
	const payload = options.omitBinary
		? undefined
		: script(
				join(dir, "payload-wasmtime"),
				options.brokenBinary ? "process.exit(1);" : WASMTIME_BODY,
			);
	script(
		join(dir, "tar"),
		`const fs=require("node:fs"),p=require("node:path");
const a=process.argv.slice(2);
const archive=a[a.indexOf("-xJf")+1];
const staging=a[a.indexOf("-C")+1];
const name=p.basename(archive).replace(/\\.tar\\.xz$/u,"");
const out=p.join(staging,name);
fs.mkdirSync(out,{recursive:true});
const payload=${JSON.stringify(payload ?? null)};
if(payload){const t=p.join(out,"wasmtime");fs.copyFileSync(payload,t);fs.chmodSync(t,0o755);}`,
	);
}

async function withTools<T>(dir: string, run: () => Promise<T>): Promise<T> {
	const saved = process.env.PATH;
	process.env.PATH = `${dir}:${dirname(process.execPath)}`;
	try {
		return await run();
	} finally {
		if (saved === undefined) delete process.env.PATH;
		else process.env.PATH = saved;
	}
}

function withProcess<T>(
	key: "platform" | "arch",
	value: string,
	run: () => T,
): T {
	const descriptor = Object.getOwnPropertyDescriptor(process, key);
	Object.defineProperty(process, key, {
		value,
		configurable: true,
	});
	try {
		return run();
	} finally {
		if (descriptor) Object.defineProperty(process, key, descriptor);
	}
}

function withPlatform<T>(value: string, run: () => T): T {
	return withProcess("platform", value, run);
}

function onLinuxX64<T>(run: () => T): T {
	return withPlatform("linux", () => withProcess("arch", "x64", run));
}

const toolsPath = (home: string) => join(home, "tools", "wasmtime");

describe("platforms the download does not cover", () => {
	it("refuses on windows with an actionable remedy", async () => {
		const tools = scratch();
		await withTools(tools, async () => {
			const promise = withPlatform("win32", () =>
				ensureWasmtimeBinary({ hoboHome: scratch(), env: {} }),
			);
			await expect(promise).rejects.toThrow(/unsupported for .*-windows/u);
			await expect(promise).rejects.toThrow(/HOBO_WASMTIME_BIN/u);
		});
	});

	it("names the triple it could not serve", async () => {
		const tools = scratch();
		await withTools(tools, async () => {
			await expect(
				withPlatform("sunos", () =>
					ensureWasmtimeBinary({ hoboHome: scratch(), env: {} }),
				),
			).rejects.toThrow(/-sunos/u);
		});
	});
});

describe("when the fetch fails", () => {
	it("reports the URL and the fetch error", async () => {
		const tools = scratch();
		fakeFetch({ fails: true });
		fakeTar(tools);
		await withTools(tools, async () => {
			const promise = ensureWasmtimeBinary({
				hoboHome: scratch(),
				env: {},
				archives: TRUSTED_TEST_ARCHIVES,
			});
			await expect(promise).rejects.toThrow(/failed to download wasmtime/u);
			await expect(promise).rejects.toThrow(/could not resolve host/u);
			await expect(promise).rejects.toThrow(
				new RegExp(`releases/download/v${PINNED_WASMTIME_VERSION}`, "u"),
			);
		});
	});

	it("installs nothing", async () => {
		const tools = scratch();
		const home = scratch();
		fakeFetch({ fails: true });
		fakeTar(tools);
		await withTools(tools, async () => {
			await expect(
				ensureWasmtimeBinary({
					hoboHome: home,
					env: {},
					archives: TRUSTED_TEST_ARCHIVES,
				}),
			).rejects.toThrow();
		});
		expect(existsSync(toolsPath(home))).toBe(false);
	});
});

describe("when the archive will not extract", () => {
	it("reports tar's error", async () => {
		const tools = scratch();
		fakeFetch();
		fakeTar(tools, { fails: true });
		await withTools(tools, async () => {
			const promise = ensureWasmtimeBinary({
				hoboHome: scratch(),
				env: {},
				archives: TRUSTED_TEST_ARCHIVES,
			});
			await expect(promise).rejects.toThrow(/failed to extract/u);
			await expect(promise).rejects.toThrow(/unexpected EOF/u);
		});
	});
});

describe("when the archive extracts but holds no binary", () => {
	it("refuses and names the path it looked at", async () => {
		const tools = scratch();
		fakeFetch();
		fakeTar(tools, { omitBinary: true });
		await withTools(tools, async () => {
			await expect(
				ensureWasmtimeBinary({
					hoboHome: scratch(),
					env: {},
					archives: TRUSTED_TEST_ARCHIVES,
				}),
			).rejects.toThrow(/wasmtime binary missing after extract/u);
		});
	});
});

describe("when the downloaded binary will not run", () => {
	it("refuses rather than reporting a successful install", async () => {
		const tools = scratch();
		fakeFetch();
		fakeTar(tools, { brokenBinary: true });
		await withTools(tools, async () => {
			await expect(
				ensureWasmtimeBinary({
					hoboHome: scratch(),
					env: {},
					archives: TRUSTED_TEST_ARCHIVES,
				}),
			).rejects.toThrow(/failed --version/u);
		});
	});
});

describe("a successful download", () => {
	async function install() {
		const tools = scratch();
		const home = scratch();
		const progress: string[] = [];
		fakeFetch();
		fakeTar(tools);
		const resolved = await withTools(tools, () =>
			ensureWasmtimeBinary({
				hoboHome: home,
				env: {},
				archives: TRUSTED_TEST_ARCHIVES,
				emitProgress: (message) => progress.push(message),
			}),
		);
		return { resolved, home, progress };
	}

	it("reports the managed path and the downloaded source", async () => {
		const { resolved, home } = await install();
		expect(resolved.source).toBe("downloaded");
		expect(resolved.binPath).toBe(toolsPath(home));
		expect(resolved.version).toBe(PINNED_WASMTIME_VERSION);
	});

	it("leaves an executable binary at the managed path", async () => {
		const { home } = await install();
		expect(statSync(toolsPath(home)).mode & 0o111).toBeGreaterThan(0);
	});

	it("leaves no partial temp file behind", async () => {
		const { home } = await install();
		expect(
			readdirSync(join(home, "tools")).filter((name) => name.endsWith(".tmp")),
		).toEqual([]);
	});

	it("is resolved directly on the next call, without downloading again", async () => {
		const { home } = await install();
		const second = await ensureWasmtimeBinary({ hoboHome: home, env: {} });
		expect(second.source).toBe("tools");
	});

	it("announces the download and the install", async () => {
		const { progress } = await install();
		expect(progress.some((line) => /downloading wasmtime/u.test(line))).toBe(
			true,
		);
		expect(progress.some((line) => /ready at/u.test(line))).toBe(true);
	});

	it("does not require a progress callback", async () => {
		const tools = scratch();
		fakeFetch();
		fakeTar(tools);
		const resolved = await withTools(tools, () =>
			ensureWasmtimeBinary({
				hoboHome: scratch(),
				env: {},
				archives: TRUSTED_TEST_ARCHIVES,
			}),
		);
		expect(resolved.source).toBe("downloaded");
	});
});

describe("the pinned release digest", () => {
	it("refuses archive bytes that do not match before extracting them", async () => {
		const tools = scratch();
		const home = scratch();
		const extractedMarker = join(tools, "extracted");
		fakeFetch();
		script(
			join(tools, "tar"),
			`require("node:fs").writeFileSync(${JSON.stringify(extractedMarker)}, "");`,
		);
		await withTools(tools, async () => {
			const promise = onLinuxX64(() =>
				ensureWasmtimeBinary({ hoboHome: home, env: {} }),
			);
			await expect(promise).rejects.toThrow(/sha256 digest mismatch/u);
			await expect(promise).rejects.toThrow(
				WASMTIME_ARCHIVES["x86_64-linux"].sha256,
			);
		});
		expect(existsSync(extractedMarker)).toBe(false);
		expect(existsSync(toolsPath(home))).toBe(false);
	});

	it("refuses a linux architecture that has no pinned digest", async () => {
		const tools = scratch();
		await withTools(tools, async () => {
			await expect(
				withPlatform("linux", () =>
					withProcess("arch", "ppc64", () =>
						ensureWasmtimeBinary({ hoboHome: scratch(), env: {} }),
					),
				),
			).rejects.toThrow(/unsupported for ppc64-linux/u);
		});
	});
});
