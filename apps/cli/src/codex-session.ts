import { createHash } from "node:crypto";
import {
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonObject,
} from "./json.js";

export type CodexGrant = {
	readonly identity: string | undefined;
	readonly approve?: (url: string, code: string) => void;
	readonly verify: (identity: string) => Promise<void>;
};

export function codexIdentity(user: string, workspace: string) {
	return createHash("sha256")
		.update(JSON.stringify([user, workspace]))
		.digest("hex");
}

export function createCodexSession(
	grant: CodexGrant,
	instructions: string,
	prompt: string,
	write: (request: JsonObject) => void,
) {
	let expected = 1,
		login: string | undefined,
		renewed = false,
		user: string | undefined,
		thread: string | undefined,
		turn: string | undefined,
		answer: string | undefined;
	let verified: string | undefined;
	let usage: { inputTokens: number; outputTokens: number } | undefined;
	const send = (id: number, method: string, params: JsonObject) => {
		expected = id;
		write({ id, method, params });
	};
	const fail = () =>
		new Error("Codex session verification or inference failed");
	function challenge() {
		if (!grant.approve) throw new Error("Codex device approval required");
		login = undefined;
		send(3, "account/login/start", { type: "chatgptDeviceCode" });
	}
	return {
		start() {
			send(1, "initialize", {
				clientInfo: { name: "hobo", title: "HoBo", version: "1.0.0" },
			});
		},
		async receive(msg: JsonObject) {
			if (msg.id !== undefined) {
				if (msg.id !== expected || msg.error || !isJsonObject(msg.result))
					throw fail();
				const result = msg.result;
				expected = 0;
				switch (msg.id) {
					case 1:
						write({ method: "initialized" });
						send(2, "account/read", { refreshToken: false });
						break;
					case 2:
					case 4: {
						if (result.account === null && msg.id === 2) {
							challenge();
							break;
						}
						if (
							!isJsonObject(result.account) ||
							result.account.type !== "chatgpt" ||
							!isJsonString(result.userId) ||
							!result.userId
						)
							throw fail();
						user = result.userId;
						send(5, "account/rateLimits/read", {});
						break;
					}
					case 3: {
						if (
							result.type !== "chatgptDeviceCode" ||
							!isJsonString(result.loginId) ||
							!result.loginId ||
							result.verificationUrl !==
								"https://auth.openai.com/codex/device" ||
							!isJsonString(result.userCode) ||
							!/^([A-Z0-9]{4,6})-([A-Z0-9]{4,6})$/.test(result.userCode)
						)
							throw fail();
						login = result.loginId;
						grant.approve?.(result.verificationUrl, result.userCode);
						break;
					}
					case 5: {
						const limits = result.rateLimits;
						if (
							!user ||
							result.ordinaryUsageAllowed !== true ||
							!isJsonString(result.accountId) ||
							!result.accountId ||
							!isJsonObject(limits) ||
							limits.rateLimitReachedType
						)
							throw fail();
						for (const window of [limits.primary, limits.secondary]) {
							if (
								window != null &&
								(!isJsonObject(window) ||
									!isJsonNumber(window.usedPercent) ||
									window.usedPercent < 0 ||
									window.usedPercent >= 100)
							)
								throw fail();
						}
						const identity = codexIdentity(user, result.accountId);
						if (grant.identity !== undefined && identity !== grant.identity)
							throw fail();
						await grant.verify(identity);
						verified = identity;
						send(6, "thread/start", {
							ephemeral: true,
							approvalPolicy: "never",
							sandbox: "read-only",
							baseInstructions: instructions,
							modelProvider: "openai",
						});
						break;
					}
					case 6: {
						if (
							!isJsonObject(result.thread) ||
							!isJsonString(result.thread.id) ||
							!result.thread.id
						)
							throw fail();
						if (!verified) throw fail();
						await grant.verify(verified);
						thread = result.thread.id;
						send(7, "turn/start", {
							threadId: thread,
							input: [{ type: "text", text: prompt, text_elements: [] }],
						});
						break;
					}
					case 7: {
						if (
							!isJsonObject(result.turn) ||
							!isJsonString(result.turn.id) ||
							!result.turn.id
						)
							throw fail();
						turn = result.turn.id;
						break;
					}
					default:
						throw fail();
				}
				return;
			}
			const p = msg.params;
			if (!isJsonObject(p)) return;
			if (
				msg.method === "account/login/completed" &&
				login &&
				p.loginId === login
			) {
				login = undefined;
				if (p.success === true)
					send(4, "account/read", { refreshToken: false });
				else if (
					!renewed &&
					isJsonString(p.error) &&
					/expired/i.test(p.error)
				) {
					renewed = true;
					challenge();
				} else throw fail();
			}
			if (!turn || p.threadId !== thread) return;
			if (
				msg.method === "turn/completed" &&
				isJsonObject(p.turn) &&
				p.turn.id === turn
			) {
				if (p.turn.status !== "completed" || !answer || !usage) throw fail();
				if (!verified) throw fail();
				await grant.verify(verified);
				turn = undefined;
				return { text: answer, usage };
			}
			if (p.turnId !== turn) return;
			if (
				msg.method === "thread/tokenUsage/updated" &&
				isJsonObject(p.tokenUsage) &&
				isJsonObject(p.tokenUsage.total)
			) {
				const { inputTokens, outputTokens } = p.tokenUsage.total;
				if (
					!isJsonNumber(inputTokens) ||
					!isJsonNumber(outputTokens) ||
					!Number.isSafeInteger(inputTokens) ||
					!Number.isSafeInteger(outputTokens) ||
					inputTokens < 0 ||
					outputTokens < 0
				)
					throw fail();
				usage = { inputTokens, outputTokens };
			}
			if (
				(msg.method === "item/started" || msg.method === "item/completed") &&
				isJsonObject(p.item)
			) {
				const item = p.item;
				if (
					item.type !== "agentMessage" &&
					item.type !== "reasoning" &&
					item.type !== "userMessage"
				)
					throw fail();
				if (
					msg.method === "item/completed" &&
					item.type === "agentMessage" &&
					isJsonString(item.text) &&
					item.phase !== "commentary"
				)
					answer = item.text;
			}
		},
	};
}
