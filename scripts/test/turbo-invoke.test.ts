import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	resolveTurboInvoke,
	turboCacheEmpty,
	workspaceTurbo,
} from "../ci/turbo-invoke.mts";

describe("turbo-invoke", () => {
	it("batches only without local results or a remote cache", (t) => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-turbo-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const env = { TURBO_CACHE_DIR: dir };
		assert.equal(turboCacheEmpty(env), true);
		assert.equal(
			turboCacheEmpty({ ...env, TURBO_CACHE: "local:rw,remote:r" }),
			false,
		);
		writeFileSync(join(dir, "task.tar.zst"), "");
		assert.equal(turboCacheEmpty(env), false);
	});
	it("uses mise for install-free planners", () => {
		assert.deepEqual(resolveTurboInvoke({ HOBO_TURBO_INVOKER: "mise" }), {
			command: "mise",
			prefix: ["exec", "--", "turbo"],
		});
	});

	it("uses the project binary without changing the command or caching flags", (t) => {
		const root = mkdtempSync(join(tmpdir(), "hobo-turbo-"));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const dir = join(root, "node_modules", ".bin");
		mkdirSync(dir, { recursive: true });
		const bin = join(dir, "turbo");
		writeFileSync(bin, "", { mode: 0o755 });
		const args = [
			"exec",
			"turbo",
			"run",
			"test",
			"--only",
			"--cache=local:,remote:",
			"--",
			"test/name with space.test.ts",
		];
		const fallback = { command: "pnpm", prefix: args };
		assert.deepEqual(
			workspaceTurbo(args, {}, root),
			process.platform === "win32"
				? fallback
				: {
						command: bin,
						prefix: args.slice(2),
					},
		);
		assert.deepEqual(
			workspaceTurbo(args, { HOBO_TURBO_INVOKER: "pnpm" }, root),
			fallback,
		);
		assert.deepEqual(workspaceTurbo(["install"], {}), {
			command: "pnpm",
			prefix: ["install"],
		});
		assert.deepEqual(workspaceTurbo(args, { HOBO_TURBO_INVOKER: "mise" }), {
			command: "mise",
			prefix: ["exec", "--", ...args.slice(1)],
		});
	});

	it("falls back to pnpm exec turbo when no workspace executable is available", () => {
		assert.deepEqual(
			resolveTurboInvoke({}, join(process.cwd(), "absent-workspace")),
			{ command: "pnpm", prefix: ["exec", "turbo"] },
		);
	});
});
