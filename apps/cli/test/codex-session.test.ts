import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createCodexRunner } from "../src/codex-runner.js";
import { codexIdentity, createCodexSession } from "../src/codex-session.js";

const account = { account: { type: "chatgpt" }, userId: "operator" };
const limits = {
	accountId: "workspace",
	ordinaryUsageAllowed: true,
	rateLimits: { primary: { usedPercent: 10 } },
};
function setup() {
	const write = vi.fn(),
		approve = vi.fn(),
		verify = vi.fn(async () => {});
	const session = createCodexSession(
		{ identity: codexIdentity("operator", "workspace"), approve, verify },
		"policy",
		"evidence",
		write,
	);
	session.start();
	return { write, verify, approve, receive: session.receive };
}
describe("Codex session", () => {
	it("withholds evidence if approval is revoked between thread creation and prompt submission", async () => {
		const { receive, verify, write } = setup();
		await receive({ id: 1, result: {} });
		await receive({ id: 2, result: account });
		await receive({ id: 5, result: limits });
		verify.mockRejectedValueOnce(new Error("revoked"));
		await expect(
			receive({ id: 6, result: { thread: { id: "thread" } } }),
		).rejects.toThrow("revoked");
		expect(write).not.toHaveBeenCalledWith(
			expect.objectContaining({ method: "turn/start" }),
		);
	});

	it("renews once, ignores a stale approval and binds usage to the approved turn", async () => {
		const { receive, write, approve, verify } = setup();
		await receive({ id: 1, result: {} });
		await receive({ id: 2, result: { account: null } });
		const verificationUrl = "https://auth.openai.com/codex/device";
		const challenge = (loginId: string, userCode: string) =>
			receive({
				id: 3,
				result: {
					type: "chatgptDeviceCode",
					loginId,
					verificationUrl,
					userCode,
				},
			});
		const login = (loginId: string, success: boolean) =>
			receive({
				method: "account/login/completed",
				params: { success, loginId, error: "expired" },
			});
		await challenge("a", "AAAA-BBBB");
		await login("a", false);
		await challenge("b", "CCCC-DDDD");
		await login("a", true);
		expect(approve.mock.calls).toEqual([
			[verificationUrl, "AAAA-BBBB"],
			[verificationUrl, "CCCC-DDDD"],
		]);
		expect(write).toHaveBeenLastCalledWith(expect.objectContaining({ id: 3 }));
		await login("b", true);
		await receive({ id: 4, result: account });
		await receive({ id: 5, result: limits });
		expect(verify).toHaveBeenCalledExactlyOnceWith(
			codexIdentity("operator", "workspace"),
		);
		await receive({ id: 6, result: { thread: { id: "t" } } });
		await receive({ id: 7, result: { turn: { id: "r" } } });
		const ids = { threadId: "t", turnId: "r" };
		const usage = { inputTokens: 12, outputTokens: 3 };
		await receive({
			method: "thread/tokenUsage/updated",
			params: { ...ids, tokenUsage: { total: usage } },
		});
		await receive({
			method: "item/completed",
			params: { ...ids, item: { type: "agentMessage", text: "ok" } },
		});
		await receive({
			method: "item/completed",
			params: {
				...ids,
				turnId: "other",
				item: { type: "agentMessage", text: "wrong" },
			},
		});
		expect(
			await receive({
				method: "turn/completed",
				params: { threadId: "t", turn: { id: "r", status: "completed" } },
			}),
		).toEqual({ text: "ok", usage });
	});
	it.each([
		{ ...limits, accountId: "other" },
		{ ...limits, ordinaryUsageAllowed: null },
		{ ...limits, rateLimits: { primary: { usedPercent: 100 } } },
	])(
		"fails closed on mismatched or unavailable included usage",
		async (result) => {
			const { receive, verify } = setup();
			await receive({ id: 1, result: {} });
			await receive({ id: 2, result: account });
			await expect(receive({ id: 5, result })).rejects.toThrow();
			expect(verify).not.toHaveBeenCalled();
		},
	);
	it("rejects API key substitution", async () => {
		const { receive } = setup();
		await receive({ id: 1, result: {} });
		await expect(
			receive({ id: 2, result: { account: { type: "apiKey" } } }),
		).rejects.toThrow();
	});
	it("stops a process waiting for approval when the caller cancels", async () => {
		const profile = await mkdtemp(join(tmpdir(), "hobo-codex-test-"));
		try {
			const executable = join(profile, "fake");
			await writeFile(
				executable,
				'#!/bin/sh\nread -r line\necho \'{"id":1,"result":{}}\'\nread -r line\nread -r line\necho \'{"id":2,"result":{"account":null}}\'\nread -r line\necho \'{"id":3,"result":{"type":"chatgptDeviceCode","verificationUrl":"https://auth.openai.com/codex/device","loginId":"one","userCode":"AAAA-BBBB"}}\'\nread -r line\n',
				{ mode: 0o700 },
			);
			const controller = new AbortController();
			const runner = createCodexRunner(
				{
					executable,
					profile,
					grant: {
						identity: undefined,
						verify: async () => {},
						approve: () => controller.abort(new Error("caller stopped")),
					},
				},
				"policy",
			);
			await expect(
				runner.run({ prompt: "test", signal: controller.signal }),
			).rejects.toThrow("caller stopped");
		} finally {
			await rm(profile, { recursive: true, force: true });
		}
	});
});

it("closes inherited output pipes when the Codex process exits before its child", async () => {
	const profile = await mkdtemp(join(tmpdir(), "hobo-codex-test-"));
	try {
		const executable = join(profile, "fake");
		await writeFile(
			executable,
			"#!/bin/sh\nread -r line\nsleep 5 &\nexit 0\n",
			{ mode: 0o700 },
		);
		const runner = createCodexRunner(
			{ executable, profile, grant: { identity: undefined, verify: vi.fn() } },
			"test",
		);
		const signal = AbortSignal.timeout(3000);
		await expect(runner.run({ prompt: "test", signal })).rejects.toThrow(
			"Codex inference unavailable or unauthorized",
		);
		expect(signal.aborted).toBe(false);
	} finally {
		await rm(profile, { recursive: true, force: true });
	}
});
