import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { budgeted, daily, dailyLimit, setDaily } from "./spending.js";

describe("browser spending across provider runs", () => {
	beforeEach(() => {
		const items = new Map<string, string>();
		vi.stubGlobal("localStorage", {
			getItem: (name: string) => items.get(name) ?? null,
			setItem: (name: string, value: string) => items.set(name, value),
			removeItem: (name: string) => items.delete(name),
		});
		vi.stubGlobal("navigator", {
			locks: { request: async (_name: string, fn: () => void) => fn() },
		});
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});
	it("blocks concurrent overspend, then returns unused capacity", async () => {
		setDaily("0.05");
		const slow = Promise.withResolvers<number>();
		const first = budgeted(
			0.05,
			() => slow.promise,
			(v) => v,
		);
		const provider = vi.fn(async () => 0.02);
		await expect(budgeted(0.02, provider, (v) => v)).rejects.toThrow(
			"daily budget",
		);
		expect(provider).not.toHaveBeenCalled();
		slow.resolve(0.03);
		await first;
		await budgeted(0.02, provider, (v) => v);
		expect(provider).toHaveBeenCalledTimes(1);
		expect(daily().used).toBe(0.05);
		expect(dailyLimit(1)).toBe(0);
		expect(dailyLimit(1, false, "0.06")).toBe(0.01);
		expect(dailyLimit(10, true, "2.5")).toBe(2);
		expect(dailyLimit(10, false, "")).toBe(10);
	});
	it("holds an unconfirmed charge until midnight and never repeats a request", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-07-22T23:59:00Z"));
		setDaily("2");
		const interrupted = vi.fn(async () => {
			throw Error("unknown");
		});
		await expect(budgeted(2, interrupted, () => 0)).rejects.toThrow("unknown");
		await expect(budgeted(2, interrupted, () => 0)).rejects.toThrow(
			"daily budget",
		);
		expect(interrupted).toHaveBeenCalledTimes(1);
		vi.setSystemTime(new Date("2026-07-23T00:00:00Z"));
		expect(daily()).toEqual({ limit: "2", used: 0 });
	});
	it("allows a free route and prevents paid runs under a zero daily limit", async () => {
		setDaily("0");
		const provider = vi.fn(async () => 0);
		await budgeted(0, provider, (v) => v);
		await expect(budgeted(0.0001, provider, (v) => v)).rejects.toThrow(
			"daily budget",
		);
		expect(provider).toHaveBeenCalledTimes(1);
	});
});
