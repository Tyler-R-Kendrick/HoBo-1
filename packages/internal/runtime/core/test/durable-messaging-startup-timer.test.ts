import { DURABLE_MESSAGING_LIMITS, type DurableMessaging } from "@hobo/core";
import { expect, it, vi } from "vitest";

const unused = async (): Promise<never> => {
	throw new Error("unexpected provider call");
};
const port: DurableMessaging = {
	limits: DURABLE_MESSAGING_LIMITS,
	ensureTopic: unused,
	ensureSubscription: unused,
	publish: unused,
	consume: unused,
	ack: unused,
	nack: unused,
	compact: unused,
	events: unused,
};

it.each(["throws", "fires synchronously", "fires then throws"] as const)(
	"does not start a topic component when its timer %s",
	async (mode) => {
		vi.resetModules();
		vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
		const timer = vi.spyOn(globalThis, "setTimeout");
		timer.mockImplementationOnce((callback) => {
			if (mode === "throws") throw new Error("timer unavailable");
			callback();
			if (mode === "fires then throws") throw new Error("timer unavailable");
			return 0 as never;
		});
		try {
			const api = await import("../src/durable-messaging-host.js");
			const lifecycle = api.createDurableMessagingLifecycle();
			const options = {
				lifecycle,
				limitsGrant: api.createDurableMessagingLimitsGrant(),
				authorize: () => true,
			};
			const host = api.createDurableMessagingWitHost(port, options);
			const other = api.createDurableMessagingWitHost(port, options);
			const instantiate = vi.fn(() => "ready");
			const component = {
				digest: `sha256:${"a".repeat(64)}`,
				imports: [api.DURABLE_MESSAGING_WIT_INTERFACE],
				instantiate,
			};
			expect(
				await api.instantiateDurableMessagingAsync(host, {
					component,
					verify: () => true,
				}),
			).toEqual({ status: "unknown" });
			expect(instantiate).not.toHaveBeenCalled();
			expect(
				await api.instantiateDurableMessagingAsync(other, {
					component,
					verify: () => true,
				}),
			).toEqual({ status: "unknown" });
		} finally {
			timer.mockRestore();
			vi.unstubAllGlobals();
			vi.resetModules();
		}
	},
);

it("keeps a started topic host usable after its timer fires late", async () => {
	vi.resetModules();
	vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
	let fire: () => void = () => {
		throw new Error("timer was not armed");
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
		const host = api.createDurableMessagingWitHost(port, {
			lifecycle: api.createDurableMessagingLifecycle(),
			limitsGrant: api.createDurableMessagingLimitsGrant(),
			authorize: () => true,
		});
		const component = {
			digest: `sha256:${"a".repeat(64)}`,
			imports: [api.DURABLE_MESSAGING_WIT_INTERFACE],
			instantiate: () => "ready",
		};
		expect(
			await api.instantiateDurableMessagingAsync(host, {
				component,
				verify: () => true,
			}),
		).toEqual({ status: "started", value: "ready" });
		fire();
		cancel.mockRestore();
		timer.mockRestore();
		expect(await host.limits()).toMatchObject({ tag: "available" });
	} finally {
		cancel.mockRestore();
		timer.mockRestore();
		vi.unstubAllGlobals();
		vi.resetModules();
	}
});
