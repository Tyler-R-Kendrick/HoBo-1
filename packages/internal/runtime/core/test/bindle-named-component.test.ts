import { expect, expectTypeOf, it, vi } from "vitest";
import { registerAsyncComponentHost } from "../src/bindle-async-component.js";
import {
	instantiateNamedBindleAsync,
	type NamedBindleImports,
	retireNamedBindleComponent,
} from "../src/bindle-named-component.js";
import { createJobWitHost, type JobWitHost } from "../src/job-wit-host.js";
import { createSchedulerWitHost } from "../src/scheduler-wit-host.js";

const attemptId = "attempt_1234567890123456";
const settings = { maxInFlight: 1, timeoutMs: 1000, verify: () => true };
function job(receipt: string) {
	return createJobWitHost(
		{
			submit: async (input) => ({
				status: "accepted",
				attemptId: input.attemptId,
				receipt,
			}),
		},
		settings,
	);
}
function stubWasm() {
	vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
}
const digest = `sha256:${"a".repeat(64)}`;

it("types named imports to their individual host contracts", () => {
	type Bindings = NamedBindleImports<{
		first: { kind: "job"; host: JobWitHost };
	}>;
	expectTypeOf<Bindings["first"]>().toEqualTypeOf<JobWitHost>();
	expectTypeOf<keyof Bindings>().toEqualTypeOf<"first">();
});

it("claims every host and retires the component when one host is revoked", async () => {
	stubWasm();
	try {
		const first = job("first");
		const second = job("second");
		const hosts = {
			first: { kind: "job", host: first },
			second: { kind: "job", host: second },
		} as const;
		const options = {
			component: {
				digest,
				imports: ["first", "second"],
				instantiate: () => "ready",
			},
			verify: () => true,
		};
		const started = await instantiateNamedBindleAsync(hosts, options);
		expect(started.status).toBe("started");
		expect(await instantiateNamedBindleAsync(hosts, options)).toEqual({
			status: "busy",
		});
		first.revoke();
		expect(
			await second.submit({ attemptId, payload: new Uint8Array() }),
		).toEqual({ tag: "rejected", val: "unauthorized" });
		retireNamedBindleComponent(started);
	} finally {
		vi.unstubAllGlobals();
	}
});

it("retires the component if claiming a started host throws", async () => {
	stubWasm();
	try {
		const host = { submit: job("first").submit, revoke: () => {} };
		let checks = 0;
		const fail = vi.fn();
		registerAsyncComponentHost(
			host,
			{
				available: () => {
					if (++checks === 5) throw new Error("unavailable");
					return true;
				},
				occupied: () => false,
				fail,
				starting: false,
				unresolved: false,
				deadline: 0,
			},
			"job",
		);
		const result = await instantiateNamedBindleAsync(
			{ first: { kind: "job", host } },
			{
				component: { digest, imports: ["first"], instantiate: () => "ready" },
				verify: () => true,
			},
		);
		expect(result).toEqual({ status: "unknown" });
		expect(fail).toHaveBeenCalledOnce();
	} finally {
		vi.unstubAllGlobals();
	}
});

it("retires all named hosts when the component owner stops", async () => {
	stubWasm();
	try {
		const first = job("first");
		const second = job("second");
		const started = await instantiateNamedBindleAsync(
			{
				first: { kind: "job", host: first },
				second: { kind: "job", host: second },
			},
			{
				component: {
					digest,
					imports: ["first", "second"],
					instantiate: () => "ready",
				},
				verify: () => true,
			},
		);
		retireNamedBindleComponent(started);
		for (const host of [first, second])
			expect(
				await host.submit({ attemptId, payload: new Uint8Array() }),
			).toEqual({ tag: "rejected", val: "unauthorized" });
	} finally {
		vi.unstubAllGlobals();
	}
});

it("routes two jobs independently through captured named bindings", async () => {
	stubWasm();
	try {
		const first = job("first");
		const second = job("second");
		const hosts = {
			first: { kind: "job", host: first },
			second: { kind: "job", host: second },
		} as const;
		const calls: string[] = [];
		const result = await instantiateNamedBindleAsync(hosts, {
			component: {
				digest,
				imports: ["first", "second"],
				instantiate: async (imports) => {
					for (const host of [imports.first, imports.second]) {
						const outcome = await host.submit({
							attemptId,
							payload: new Uint8Array([1]),
						});
						if (outcome.tag !== "accepted") throw new Error("submit failed");
						calls.push(outcome.val.receipt);
					}
					return "ready";
				},
			},
			verify: (_component, captured) =>
				Object.isFrozen(captured) &&
				captured.first.host === first &&
				captured.second.host === second,
		});
		expect(result).toEqual({ status: "started", value: "ready" });
		expect(calls).toEqual(["first", "second"]);
	} finally {
		vi.unstubAllGlobals();
	}
});

it("rejects wrong kinds, reused hosts, malformed names and unbound imports", async () => {
	stubWasm();
	try {
		const first = job("first");
		const second = job("second");
		const component = {
			digest,
			imports: ["first", "second"],
			instantiate: () => "ready",
		};
		const options = { component, verify: () => true };
		const scheduler = createSchedulerWitHost(
			{ every: async () => ({ tag: "denied", val: "unavailable" }) },
			settings,
		);
		expect(() =>
			// oxlint-disable-next-line anti-slop/no-reflect-apply
			Reflect.apply(instantiateNamedBindleAsync, undefined, [
				{ first: { kind: "x".repeat(1000), host: first } },
				options,
			]),
		).toThrow("invalid_component");
		expect(() =>
			// oxlint-disable-next-line anti-slop/no-reflect-apply
			Reflect.apply(instantiateNamedBindleAsync, undefined, [
				{ first: { kind: "job", host: scheduler } },
				options,
			]),
		).toThrow("invalid_component");
		expect(() =>
			instantiateNamedBindleAsync(
				{ Bad_Name: { kind: "job", host: first } },
				options,
			),
		).toThrow("invalid_component");
		await expect(
			instantiateNamedBindleAsync(
				{
					first: { kind: "job", host: first },
					second: { kind: "job", host: first },
				},
				options,
			),
		).rejects.toThrow("invalid_component");
		await expect(
			instantiateNamedBindleAsync(
				{
					first: { kind: "job", host: first },
					second: { kind: "job", host: second },
				},
				{
					...options,
					component: { ...component, imports: ["first", "second", "other"] },
				},
			),
		).rejects.toThrow("async_interface_unverified");
	} finally {
		vi.unstubAllGlobals();
	}
});

it("retires every named host when startup becomes uncertain", async () => {
	stubWasm();
	try {
		const first = job("first");
		const second = job("second");
		const result = await instantiateNamedBindleAsync(
			{
				first: { kind: "job", host: first },
				second: { kind: "job", host: second },
			},
			{
				component: {
					digest,
					imports: ["first", "second"],
					instantiate: () => {
						first.revoke();
						return "ready";
					},
				},
				verify: () => true,
			},
		);
		expect(result.status).toBe("unknown");
		expect(
			await second.submit({ attemptId, payload: new Uint8Array() }),
		).toEqual({ tag: "rejected", val: "unauthorized" });
	} finally {
		vi.unstubAllGlobals();
	}
});
