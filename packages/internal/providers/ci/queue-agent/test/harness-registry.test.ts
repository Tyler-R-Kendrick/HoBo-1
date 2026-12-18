import { describe, expect, it } from "vitest";
import {
	createHarnessRegistry,
	type HarnessCapabilities,
	type HarnessFactory,
} from "../src/harness-registry.js";

const profile: HarnessCapabilities = {
	output: "json",
	tools: "none",
	sandbox: "empty",
	streaming: true,
	continuation: false,
	accounting: "tokens",
	login: "subscription",
	unattended: true,
};
const usage = { inputTokens: 3, outputTokens: 2 };

function fixture(mode = "ok") {
	const events: string[] = [];
	let resume: () => void = () => {};
	const stalled = new Promise<void>((resolve) => {
		resume = resolve;
	});
	const controller = new AbortController();
	const registry = createHarnessRegistry();
	const factory: HarnessFactory = {
		id: "codex",
		capabilities: profile,
		async authorize() {
			events.push("authorize");
			return mode !== "deny";
		},
		async open() {
			events.push("open");
			if (mode === "startup") throw new Error("canary");
			return {
				async *stream() {
					events.push("stream");
					yield { text: "one" };
					if (mode === "stall") await stalled;
					if (mode === "failed") throw new Error("canary");
					if (mode === "interrupted") controller.abort();
					if (mode === "invalid-output") yield { text: "x".repeat(1_048_576) };
					yield { text: "two" };
					yield { usage };
				},
				abort() {
					events.push("abort");
				},
				async dispose() {
					events.push("dispose");
					resume();
					if (mode === "cleanup") throw new Error("canary");
				},
			};
		},
	};
	registry.register(factory);
	return {
		events,
		registry,
		factory,
		turn: { prompt: "data", signal: controller.signal },
	};
}

describe("host harness registry", () => {
	it("selects lazily and creates a new authorized session for each turn", async () => {
		const { events, registry, turn } = fixture();
		expect(registry.describe("codex")).toEqual(profile);
		const runner = registry.resolve("codex", profile);
		expect(events).toEqual([]);
		for (let i = 0; i < 2; i++)
			expect(await runner.run(turn)).toEqual({ text: "onetwo", usage });
		const cycle = ["authorize", "open", "stream", "dispose"];
		expect(events).toEqual([...cycle, ...cycle]);
	});
	it("rejects unsupported profiles, unknown and duplicate names before startup", () => {
		const { registry, factory, events } = fixture();
		expect(() => registry.register(factory)).toThrow("duplicate");
		expect(() => registry.resolve("unknown", profile)).toThrow("missing");
		const unsupported: Partial<HarnessCapabilities>[] = [
			{ output: "schema" },
			{ login: "api-key" },
			{ tools: "scoped" },
			{ continuation: true },
			{ sandbox: "workspace" },
			{ accounting: "unknown" },
		];
		for (const override of unsupported)
			expect(() =>
				registry.resolve("codex", { ...profile, ...override }),
			).toThrow("unsupported");
		expect(events).toEqual([]);
	});
	it("interrupts a stalled stream before waiting for disposal", async () => {
		const { registry, events, turn } = fixture("stall");
		await expect(
			registry
				.resolve("codex", profile)
				.run({ ...turn, signal: AbortSignal.timeout(50) }),
		).rejects.toMatchObject({ code: "interrupted" });
		expect(events).toEqual(["authorize", "open", "stream", "abort", "dispose"]);
	});
	it.each([
		"denied",
		"startup",
		"interrupted",
		"invalid-output",
		"failed",
		"cleanup",
	])("sanitizes %s and disposes every opened session", async (code) => {
		const { registry, events, turn } = fixture(
			code === "denied" ? "deny" : code,
		);
		await expect(
			registry.resolve("codex", profile).run(turn),
		).rejects.toMatchObject({ code, message: `Harness ${code}` });
		if (code === "denied") expect(events).toEqual(["authorize"]);
		else if (code === "startup") expect(events).toEqual(["authorize", "open"]);
		else
			expect(events).toEqual([
				"authorize",
				"open",
				"stream",
				...(code === "interrupted" ? ["abort"] : []),
				"dispose",
			]);
	});
});
