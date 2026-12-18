/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */
import { afterEach, expect, expectTypeOf, it, vi } from "vitest";
import { registerAsyncComponentHost } from "../src/bindle-async-component.js";
import { BINDLE_KV_WIT_INTERFACE } from "../src/bindle-kv-host.js";
import { instantiateNamedBindleAsync } from "../src/bindle-named-component.js";
import {
	type BindleAsyncImports,
	instantiateBindleAsync,
} from "../src/bindle-storage-component.js";
import {
	createJobWitHost,
	JOB_WIT_INTERFACE,
	type JobWitHost,
} from "../src/job-wit-host.js";
import {
	createNotificationWitHost,
	NOTIFICATION_WIT_INTERFACE,
	type NotificationWitHost,
} from "../src/notification-wit-host.js";
import {
	createSchedulerWitHost,
	SCHEDULER_WIT_INTERFACE,
	type SchedulerWitHost,
} from "../src/scheduler-wit-host.js";

afterEach(() => vi.unstubAllGlobals());
function hosts() {
	const options = { maxInFlight: 1, timeoutMs: 100, verify: () => true };
	return {
		job: createJobWitHost(
			{ submit: async () => ({ status: "rejected", code: "unavailable" }) },
			options,
		),
		notification: createNotificationWitHost(
			{ send: async () => ({ status: "rejected", code: "capacity" }) },
			options,
		),
		scheduler: createSchedulerWitHost(
			{ every: async () => ({ tag: "denied", val: "unsupported" }) },
			options,
		),
	};
}

it("routes and retires named job, notification and scheduler hosts as one component", async () => {
	vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
	const selected = hosts();
	const result = await instantiateNamedBindleAsync(
		{
			worker: { kind: "job", host: selected.job },
			alerts: { kind: "notification", host: selected.notification },
			clock: { kind: "scheduler", host: selected.scheduler },
		},
		{
			component: {
				digest: `sha256:${"d".repeat(64)}`,
				imports: ["worker", "alerts", "clock"],
				instantiate: async (imports) => [
					await imports.worker.submit({
						attemptId: "attempt_1234567890123456",
						payload: new Uint8Array(),
					}),
					await imports.alerts.send({
						attemptId: "attempt_1234567890123456",
						body: "hello",
					}),
					await imports.clock.every({ scheduleId: "nightly", everyMs: 5000n }),
				],
			},
			verify: () => true,
		},
	);
	expect(result).toEqual({
		status: "started",
		value: [
			{ tag: "rejected", val: "unavailable" },
			{ tag: "rejected", val: "capacity" },
			{ tag: "denied", val: "unsupported" },
		],
	});
	selected.notification.revoke();
	expect(
		await selected.scheduler.every({ scheduleId: "nightly", everyMs: 5000n }),
	).toEqual({ tag: "denied", val: "unavailable" });
});

it("exposes selected operation interfaces in composed component types", () => {
	type Selected = BindleAsyncImports<{
		job: JobWitHost;
		notification: NotificationWitHost;
		scheduler: SchedulerWitHost;
	}>;
	expectTypeOf<keyof Selected>().toEqualTypeOf<
		| typeof JOB_WIT_INTERFACE
		| "hobo:job/job"
		| typeof NOTIFICATION_WIT_INTERFACE
		| "hobo:notification/notification"
		| typeof SCHEDULER_WIT_INTERFACE
		| "hobo:scheduler/scheduler"
	>();
});

it("starts every nonempty operation combination and rejects unbound imports", async () => {
	vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
	const selected = hosts();
	const entries = [
		["job", JOB_WIT_INTERFACE, selected.job],
		["notification", NOTIFICATION_WIT_INTERFACE, selected.notification],
		["scheduler", SCHEDULER_WIT_INTERFACE, selected.scheduler],
	] as const;
	for (let mask = 1; mask < 8; mask++) {
		const chosen = entries.filter(
			(_entry, index) => (mask & (1 << index)) !== 0,
		);
		const chosenHosts = Object.fromEntries(
			chosen.map(([key, _name, host]) => [key, host]),
		);
		const imports = chosen.map(([_key, name]) => name);
		const component = {
			digest: `sha256:${"a".repeat(64)}`,
			imports,
			instantiate: (table: unknown) =>
				typeof table === "object" &&
				table !== null &&
				chosen.every(
					([_key, name, host]) =>
						Object.getOwnPropertyDescriptor(table, name)?.value === host,
				),
		};
		expect(
			await instantiateBindleAsync(chosenHosts, {
				component,
				verify: () => true,
			}),
		).toEqual({ status: "started", value: true });
		const missing = entries.find(
			(_entry, index) => (mask & (1 << index)) === 0,
		);
		if (missing)
			await expect(
				instantiateBindleAsync(chosenHosts, {
					component: { ...component, imports: [...imports, missing[1]] },
					verify: () => true,
				}),
			).rejects.toThrow("bindle_async.async_interface_unverified");
	}
});

it("retires every operation host when one is revoked during startup", async () => {
	vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
	const selected = hosts();
	let finish!: () => void;
	const component = {
		digest: `sha256:${"b".repeat(64)}`,
		imports: [
			JOB_WIT_INTERFACE,
			NOTIFICATION_WIT_INTERFACE,
			SCHEDULER_WIT_INTERFACE,
		],
		instantiate: async () => {
			await new Promise<void>((resolve) => {
				finish = resolve;
			});
			return "started";
		},
	};
	const starting = instantiateBindleAsync(selected, {
		component,
		verify: () => true,
	});
	await vi.waitFor(() => expect(finish).toBeDefined());
	selected.notification.revoke();
	finish();
	expect(await starting).toEqual({ status: "unknown" });
	expect(
		await selected.job.submit({
			attemptId: "attempt_1234567890123456",
			payload: new Uint8Array([1]),
		}),
	).toEqual({ tag: "rejected", val: "unauthorized" });
	expect(
		await selected.scheduler.every({ scheduleId: "nightly", everyMs: 5000n }),
	).toEqual({ tag: "denied", val: "unavailable" });
});

it("composes operation hosts with a storage host", async () => {
	vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
	const kv = {
		get: async () => ({ tag: "ok", val: undefined }) as const,
		set: async () => ({ tag: "ok" }) as const,
		delete: async () => ({ tag: "ok" }) as const,
	};
	registerAsyncComponentHost(kv, {
		available: () => true,
		occupied: () => false,
		fail: () => {},
		starting: false,
		unresolved: false,
		deadline: 0,
	});
	const selected = { kv, ...hosts() };
	const component = {
		digest: `sha256:${"c".repeat(64)}`,
		imports: [
			BINDLE_KV_WIT_INTERFACE,
			JOB_WIT_INTERFACE,
			NOTIFICATION_WIT_INTERFACE,
			SCHEDULER_WIT_INTERFACE,
		],
		instantiate: () => "started",
	};
	expect(
		await instantiateBindleAsync(selected, {
			component,
			verify: (_candidate, actual) =>
				actual.kv === kv &&
				actual.job === selected.job &&
				actual.notification === selected.notification &&
				actual.scheduler === selected.scheduler,
		}),
	).toEqual({ status: "started", value: "started" });
});
