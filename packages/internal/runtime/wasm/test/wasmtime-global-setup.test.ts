import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import setup, {
	TEST_TOOLS_HOME_ENV,
	testToolsHome,
} from "./wasmtime-global-setup.js";

const scratch = mkdtempSync(join(tmpdir(), "hobo-wasmtime-setup-"));
afterAll(() => {
	rmSync(scratch, { recursive: true, force: true });
});
afterEach(() => {
	vi.unstubAllEnvs();
});

function standInWasmtime(home: string): string {
	mkdirSync(join(home, "tools"), { recursive: true });
	const bin = join(home, "tools", "wasmtime");
	writeFileSync(
		bin,
		"#!/bin/sh\necho 'wasmtime 99.0.0 (stand-in 2026-01-01)'\n",
	);
	chmodSync(bin, 0o755);
	return bin;
}

describe("the wasmtime global setup", () => {
	it("caches per user: where HOBO_TEST_TOOLS_HOME names, else under XDG_CACHE_HOME, else under the account's own home", () => {
		const home = join(scratch, "account");
		const account = () => home;
		expect(testToolsHome({ HOME: join(scratch, "replaced") }, account)).toBe(
			join(home, ".cache", "hobo-test-tools"),
		);
		expect(
			testToolsHome({ XDG_CACHE_HOME: join(scratch, "xdg") }, account),
		).toBe(join(scratch, "xdg", "hobo-test-tools"));
		expect(testToolsHome({ XDG_CACHE_HOME: "relative" }, account)).toBe(
			join(home, ".cache", "hobo-test-tools"),
		);
		expect(
			testToolsHome(
				{
					[TEST_TOOLS_HOME_ENV]: " /somewhere/else ",
					XDG_CACHE_HOME: join(scratch, "xdg"),
				},
				account,
			),
		).toBe("/somewhere/else");
	});

	it("defaults outside the worktree and outside any HoBo home", () => {
		const repo = resolve(import.meta.dirname, "..", "..", "..", "..", "..");
		const cache = testToolsHome({ HOME: join(scratch, "replaced") });
		expect(isAbsolute(cache)).toBe(true);
		expect(relative(repo, cache).startsWith("..")).toBe(true);
		expect(cache.split(sep)).not.toContain(".hobo");
		expect(cache.startsWith(join(scratch, "replaced"))).toBe(false);
	});

	it.skipIf(process.platform === "win32")(
		"takes wasmtime from the test tools cache and leaves the user's HoBo home alone",
		async () => {
			const user = join(scratch, "user");
			const trap = standInWasmtime(join(user, ".hobo"));
			const tools = join(scratch, "tools");
			const cached = standInWasmtime(tools);
			vi.stubEnv("HOME", user);
			vi.stubEnv("HOBO_HOME", "");
			vi.stubEnv("HOBO_WASMTIME_BIN", undefined);
			vi.stubEnv(TEST_TOOLS_HOME_ENV, tools);
			await setup();
			expect(process.env.HOBO_WASMTIME_BIN).toBe(cached);
			expect(process.env.HOBO_WASMTIME_BIN).not.toBe(trap);
			expect(readdirSync(join(user, ".hobo", "tools"))).toEqual(["wasmtime"]);
		},
	);
});
