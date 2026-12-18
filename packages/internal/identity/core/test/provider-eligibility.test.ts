import { expect, it } from "vitest";
import {
	eligibleForInference,
	type InferenceReview,
	type InferenceUse,
} from "../src/provider-eligibility.js";

const adapters: InferenceUse["adapter"][] = [
	"codex",
	"claude-code",
	"pi",
	"opencode",
	"gateway",
	"direct",
	"local",
];
it.each(adapters)(
	"binds %s use to a current, matching and revocable host review",
	(adapter) => {
		const use: InferenceUse = {
			adapter,
			version: "1.2.3",
			provider: "engine",
			account: "a",
			tenant: "t",
			owner: "o",
			host: "worker",
			mode: "unattended",
			custody: "workload",
			billing: adapter === "local" ? "local" : "metered",
			data: "private",
			forwarded: false,
		};
		const review: InferenceReview = {
			use,
			reviewer: "policy",
			sources: ["https://terms.example/1"],
			reviewedAtMs: 1,
			reviewDueMs: 5,
			approved: true,
			revoked: false,
		};
		expect(eligibleForInference(use, undefined, 2)).toBe(false);
		expect(eligibleForInference(use, review, 2)).toBe(true);
		expect(eligibleForInference(use, { ...review, revoked: true }, 2)).toBe(
			false,
		);
		expect(eligibleForInference(use, review, 5)).toBe(false);
		expect(eligibleForInference({ ...use, account: "b" }, review, 2)).toBe(
			false,
		);
		expect(
			eligibleForInference({ ...use, data: "restricted" }, review, 2),
		).toBe(false);
		const reviewed = (change: Partial<InferenceUse>) => {
			const candidate = { ...use, ...change };
			return eligibleForInference(candidate, { ...review, use: candidate }, 2);
		};
		expect(reviewed({ host: "sandbox", forwarded: true })).toBe(false);
		for (const host of ["relay", "sandbox", "worker", "owner"] as const) {
			expect(
				reviewed({
					host,
					custody: "owner",
					billing: "subscription",
					mode: "delegated",
				}),
			).toBe(false);
			expect(
				reviewed({
					host,
					custody: "owner",
					billing: "subscription",
					mode: "multi-tenant",
				}),
			).toBe(false);
		}
		expect(
			reviewed({
				host: "owner",
				custody: "owner",
				billing: "subscription",
				mode: "interactive",
			}),
		).toBe(adapter !== "local" && adapter !== "gateway");
	},
);

it("denies unrecognized values in both the requested use and persisted review", () => {
	const use: InferenceUse = {
		adapter: "codex",
		version: "1",
		provider: "provider",
		account: "account",
		owner: "owner",
		tenant: "tenant",
		host: "worker",
		mode: "unattended",
		custody: "workload",
		billing: "metered",
		data: "private",
		forwarded: false,
	};
	const review: InferenceReview = {
		use,
		reviewer: "policy",
		sources: ["https://terms.example"],
		approved: true,
		revoked: false,
		reviewedAtMs: 1,
		reviewDueMs: 5,
	};
	for (const key of ["host", "mode", "data", "adapter", "billing", "custody"]) {
		const candidate = { ...use, [key]: "future-value" };
		expect(
			eligibleForInference(candidate, { ...review, use: candidate }, 2),
		).toBe(false);
	}
	for (const patch of [{ account: 123 }, { provider: "untrusted\nsource" }]) {
		const candidate = JSON.parse(JSON.stringify({ ...use, ...patch }));
		expect(
			eligibleForInference(candidate, { ...review, use: candidate }, 2),
		).toBe(false);
	}
	for (const patch of [
		{ use: null },
		{ sources: [{}] },
		{ reviewer: 42 },
		{ sources: "https://terms.example" },
		{ sources: ["https://user:password@example.org"] },
	]) {
		expect(
			eligibleForInference(
				use,
				JSON.parse(JSON.stringify({ ...review, ...patch })),
				2,
			),
		).toBe(false);
	}
});
