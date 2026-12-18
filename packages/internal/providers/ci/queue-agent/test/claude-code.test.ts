import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type ClaudeCodeOptions,
	createClaudeCodeFactory,
	createHarnessRegistry,
} from "../src/ai-sdk-engine.js";
import { createHarnessEngine } from "../src/harness-engine.js";

describe.skipIf(process.platform === "win32")("native Claude Code", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "hobo-cc-test-"));
		const source = readFileSync(
			new URL("./fixtures/claude.mjs", import.meta.url),
			"utf8",
		);
		writeFileSync(
			join(dir, "fixture.mjs"),
			`#!${process.execPath}\n${source}`,
			{ mode: 0o700 },
		);
	});
	afterEach(() => {
		rmSync(dir, { force: true, recursive: true });
	});
	function fixture(changes: Partial<ClaudeCodeOptions> = {}) {
		const factory = createClaudeCodeFactory({
			executable: join(dir, "fixture.mjs"),
			model: "claude-sonnet-5-5",
			authorize: async () => true,
			credential: async () => "fixture-only",
			maxInputTokens: 20,
			maxOutputTokens: 4,
			timeoutMs: 5000,
			...changes,
		});
		const registry = createHarnessRegistry();
		registry.register(factory);
		const runner = registry.resolve(factory.id, factory.capabilities);
		return {
			runner,
			registry,
			factory,
			run: (prompt: string, signal = new AbortController().signal) =>
				runner.run({ prompt, signal }),
		};
	}

	it("runs a fresh isolated review and conflict, accounting for cache writes and reads", async () => {
		const { runner, run } = fixture();
		const review = await run("review");
		expect(JSON.parse(review.text)).toEqual({ findings: [] });
		expect(review.usage).toEqual({ inputTokens: 20, outputTokens: 4 });
		const first = readFileSync(join(dir, "root"), "utf8");
		expect(existsSync(first)).toBe(false);
		const engine = createHarnessEngine({
			id: "cc",
			adapter: "claude-code",
			runner,
		});
		expect(
			await engine.resolve({
				path: "src/a.ts",
				oursLabel: "pull request #1",
				theirsLabel: "main",
				regions: [
					{
						id: 0,
						ours: "a\n",
						base: "",
						theirs: "b\n",
						before: "",
						after: "",
					},
				],
				maxOutputTokens: 100,
				signal: new AbortController().signal,
			}),
		).toEqual({
			regions: [{ id: 0, resolution: "a\nb\n", confidence: 0.9 }],
			usage: review.usage,
		});
		const second = readFileSync(join(dir, "root"), "utf8");
		expect(second).not.toBe(first);
		expect(existsSync(second)).toBe(false);
	});
	it("denies aliases, ineligible sessions, absent dependencies and revoked credentials without fallback", async () => {
		const credential = vi.fn(async () => "fixture-only");
		const { registry, factory, run } = fixture({
			credential,
			authorize: async () => false,
		});
		expect(() => fixture({ model: "sonnet" })).toThrow("unsupported");
		expect(() => fixture({ executable: "claude" })).toThrow("unsupported");
		expect(() =>
			registry.resolve(factory.id, {
				...factory.capabilities,
				login: "subscription",
			}),
		).toThrow("unsupported");
		await expect(run("review")).rejects.toMatchObject({ code: "denied" });
		await expect(
			fixture({ credential, executable: join(dir, "absent") }).run("review"),
		).rejects.toMatchObject({ code: "startup" });
		expect(credential).not.toHaveBeenCalled();
		let active = true;
		await expect(
			fixture({
				authorize: async () => active,
				credential: async () => {
					active = false;
					return "fixture-only";
				},
			}).run("review"),
		).rejects.toMatchObject({ code: "denied" });
		expect(existsSync(join(dir, "root"))).toBe(false);
	});
	it.each([
		"oversize",
		"switch",
		"incomplete",
		"invalid",
		"echo",
		"fail",
		"input",
		"output",
	])("rejects %s without returning subprocess data", async (mode) => {
		const { run } = fixture({
			maxInputTokens: mode === "input" ? 19 : 20,
			maxOutputTokens: mode === "output" ? 3 : 4,
		});
		const code = mode === "fail" ? "failed" : "invalid-output";
		await expect(run(mode)).rejects.toMatchObject({
			code,
			message: `Harness ${code}`,
		});
		expect(existsSync(readFileSync(join(dir, "root"), "utf8"))).toBe(false);
	});
	it("bounds waiting on an unresponsive credential broker", async () => {
		const { run } = fixture({
			timeoutMs: 100,
			credential: () => new Promise(() => {}),
		});
		await expect(run("review")).rejects.toMatchObject({ code: "interrupted" });
		expect(existsSync(join(dir, "root"))).toBe(false);
	});
	it("terminates the child group and removes its private workspace before cancellation settles", async () => {
		const controller = new AbortController();
		const result = fixture().run("stall", controller.signal);
		await vi.waitFor(
			() => expect(existsSync(join(dir, "started"))).toBe(true),
			{ timeout: 3000 },
		);
		controller.abort();
		await expect(result).rejects.toMatchObject({ code: "interrupted" });
		expect(existsSync(readFileSync(join(dir, "root"), "utf8"))).toBe(false);
		await wait(600);
		expect(existsSync(join(dir, "alive"))).toBe(false);
	});
});
