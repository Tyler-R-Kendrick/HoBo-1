import { performance } from "node:perf_hooks";
import { DURABLE_MESSAGING_LIMITS, type DurableMessaging } from "@hobo/core";
import { expect, it, vi } from "vitest";

const operation = {
	id: "v1.2000000000000.abcdefghijklmnop",
	expiresAtMs: 2_000_000_000_000n,
};
const unused = async (): Promise<never> => {
	throw new Error("unexpected provider call");
};
function port(ensureTopic: DurableMessaging["ensureTopic"]): DurableMessaging {
	return {
		limits: DURABLE_MESSAGING_LIMITS,
		ensureTopic,
		ensureSubscription: unused,
		publish: unused,
		consume: unused,
		ack: unused,
		nack: unused,
		compact: unused,
		events: unused,
	};
}

it.each(["throws", "fires synchronously", "fires then throws"] as const)(
	"does not dispatch or retain capacity when topic timer setup %s",
	async (mode) => {
		vi.resetModules();
		const timer = vi.spyOn(globalThis, "setTimeout");
		timer.mockImplementationOnce((callback) => {
			if (mode === "throws") throw new Error("timer unavailable");
			callback();
			if (mode === "fires then throws") throw new Error("timer unavailable");
			return 0 as never;
		});
		try {
			const api = await import("../src/durable-messaging-host.js");
			const ensureTopic = vi.fn<DurableMessaging["ensureTopic"]>(
				async ({ topic }) => ({ status: "committed", value: { topic } }),
			);
			const host = api.createDurableMessagingWitHost(port(ensureTopic), {
				lifecycle: api.createDurableMessagingLifecycle({ maxInFlight: 1 }),
				limitsGrant: api.createDurableMessagingLimitsGrant(),
				authorize: () => true,
			});
			expect(await host.ensureTopic({ operation, topic: "orders" })).toEqual({
				tag: "unknown",
				val: operation,
			});
			expect(ensureTopic).not.toHaveBeenCalled();
			expect(await host.ensureTopic({ operation, topic: "orders" })).toEqual({
				tag: "committed",
				val: { topic: "orders" },
			});
			expect(ensureTopic).toHaveBeenCalledTimes(1);
		} finally {
			timer.mockRestore();
			vi.resetModules();
		}
	},
);

it("does not dispatch if the topic deadline expires while arming its timer", async () => {
	vi.resetModules();
	let now = 0;
	const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
	const timer = vi.spyOn(globalThis, "setTimeout");
	timer.mockImplementationOnce(() => {
		now = 1000;
		return 0 as never;
	});
	try {
		const api = await import("../src/durable-messaging-host.js");
		const ensureTopic = vi.fn<DurableMessaging["ensureTopic"]>(
			async ({ topic }) => ({ status: "committed", value: { topic } }),
		);
		const host = api.createDurableMessagingWitHost(port(ensureTopic), {
			lifecycle: api.createDurableMessagingLifecycle({ maxInFlight: 1 }),
			limitsGrant: api.createDurableMessagingLimitsGrant(),
			timeoutMs: 1000,
			authorize: () => true,
		});
		expect(await host.ensureTopic({ operation, topic: "orders" })).toEqual({
			tag: "unknown",
			val: operation,
		});
		expect(ensureTopic).not.toHaveBeenCalled();
		expect(await host.ensureTopic({ operation, topic: "orders" })).toEqual({
			tag: "committed",
			val: { topic: "orders" },
		});
	} finally {
		timer.mockRestore();
		clock.mockRestore();
		vi.resetModules();
	}
});

it("keeps a completed topic result when timer cancellation fails", async () => {
	vi.resetModules();
	let fire: () => void = () => {
		throw new Error("timer missing");
	};
	const timer = vi.spyOn(globalThis, "setTimeout");
	timer.mockImplementationOnce((callback) => {
		fire = callback;
		return 0 as never;
	});
	const cancel = vi.spyOn(globalThis, "clearTimeout").mockImplementation(() => {
		throw new Error("timer cancellation unavailable");
	});
	try {
		const api = await import("../src/durable-messaging-host.js");
		const ensureTopic = vi.fn<DurableMessaging["ensureTopic"]>(
			async ({ topic }) => ({ status: "committed", value: { topic } }),
		);
		const host = api.createDurableMessagingWitHost(port(ensureTopic), {
			lifecycle: api.createDurableMessagingLifecycle({ maxInFlight: 1 }),
			limitsGrant: api.createDurableMessagingLimitsGrant(),
			authorize: () => true,
		});
		const pending = host.ensureTopic({ operation, topic: "orders" });
		await new Promise((resolve) => setImmediate(resolve));
		fire();
		expect(await pending).toEqual({
			tag: "committed",
			val: { topic: "orders" },
		});
		cancel.mockRestore();
		timer.mockRestore();
		expect(await host.limits()).toMatchObject({ tag: "available" });
	} finally {
		cancel.mockRestore();
		timer.mockRestore();
		vi.resetModules();
	}
});
