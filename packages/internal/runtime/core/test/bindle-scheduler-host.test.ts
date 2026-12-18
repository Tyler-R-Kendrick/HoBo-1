import { parseIsoInstant, type SchedulerPort } from "@hobo/core";
import { expect, it, vi } from "vitest";
import { createBindleSchedulerWitHost } from "../src/bindle-scheduler-host.js";

const graph = {
	bindleName: "shop",
	applicationName: "web",
	resources: {
		web: {
			name: "web",
			kind: "web",
			declaredAllow: [],
			dependsOn: ["schedule", "schedule"],
		},
		first: {
			name: "first",
			kind: "schedule",
			declaredAllow: [],
			dependsOn: [],
		},
		second: {
			name: "second",
			kind: "schedule",
			declaredAllow: [],
			dependsOn: [],
		},
	},
	edges: [
		{ from: "web", to: "first" },
		{ from: "web", to: "second" },
	],
};
const request = { scheduleId: "nightly", everyMs: 5000n };
function fixture() {
	const makePort = () => ({
		every: vi.fn<SchedulerPort["every"]>(async (id, spec) => ({
			tag: "ok" as const,
			val: {
				scheduleId: id,
				everyMs: spec.everyMs,
				nextFireAt: parseIsoInstant("2026-06-26T00:00:05.000Z"),
				deduped: false,
			},
		})),
	});
	const first = makePort(),
		second = makePort();
	const bindings = [
		{ resourceName: "first", port: first, maxInFlight: 1, timeoutMs: 100 },
		{ resourceName: "second", port: second, maxInFlight: 1, timeoutMs: 100 },
	] as const;
	return { first, second, bindings, verify: vi.fn(() => true) };
}
it("routes each named schedule through its matching grant and port", async () => {
	const f = fixture();
	const host = createBindleSchedulerWitHost(graph, f.bindings, {
		verify: f.verify,
	});
	expect((await host.scheduler("first").every(request)).tag).toBe("ok");
	expect((await host.scheduler("second").every(request)).tag).toBe("ok");
	expect(f.verify).toHaveBeenCalledWith(
		expect.objectContaining({
			grant: { resourceName: "first", allow: [] },
			port: f.first,
			scheduleId: "nightly",
		}),
	);
	expect(() => host.scheduler("missing")).toThrow();
	host.revoke();
	expect(await host.scheduler("first").every(request)).toEqual({
		tag: "denied",
		val: "unavailable",
	});
	expect(f.first.every).toHaveBeenCalledOnce();
});
it("rejects missing, duplicated, aliased, or unsupported bindings", () => {
	const f = fixture();
	expect(() =>
		createBindleSchedulerWitHost(graph, f.bindings.slice(0, 1), {
			verify: f.verify,
		}),
	).toThrow();
	expect(() =>
		createBindleSchedulerWitHost(graph, [f.bindings[0], f.bindings[0]], {
			verify: f.verify,
		}),
	).toThrow();
	expect(() =>
		createBindleSchedulerWitHost(
			graph,
			[f.bindings[0], { ...f.bindings[1], port: f.first }],
			{ verify: f.verify },
		),
	).toThrow();
	expect(() =>
		createBindleSchedulerWitHost(
			{
				...graph,
				resources: {
					...graph.resources,
					first: { ...graph.resources.first, declaredAllow: ["write"] },
				},
			},
			f.bindings,
			{ verify: f.verify },
		),
	).toThrow();
});
it("quarantines asynchronous authority before contacting any provider", async () => {
	const f = fixture();
	const verify = vi.fn().mockRejectedValue(new Error("unavailable"));
	const host = createBindleSchedulerWitHost(graph, f.bindings, { verify });
	expect(await host.scheduler("first").every(request)).toEqual({
		tag: "denied",
		val: "unavailable",
	});
	expect(await host.scheduler("second").every(request)).toEqual({
		tag: "denied",
		val: "unavailable",
	});
	expect(verify).toHaveBeenCalledOnce();
	expect(f.first.every).not.toHaveBeenCalled();
	expect(f.second.every).not.toHaveBeenCalled();
});

it("routes identified cron requests through their grant and revocation", async () => {
	const f = fixture();
	const cron = vi.fn(
		async (
			id: Parameters<SchedulerPort["every"]>[0],
			spec: { expression: string },
		) => ({
			tag: "ok" as const,
			val: {
				scheduleId: id,
				expression: spec.expression,
				nextFireAt: parseIsoInstant("2026-06-26T03:00:00.000Z"),
				deduped: false,
			},
		}),
	);
	const port = { ...f.first, cron };
	const host = createBindleSchedulerWitHost(
		graph,
		[{ ...f.bindings[0], port }, f.bindings[1]],
		{ verify: f.verify },
	);
	const request = { scheduleId: "daily", expr: "0 3 * * *" };
	expect(await host.scheduler("first").cron(request)).toMatchObject({
		tag: "ok",
		val: { scheduleId: "daily", expr: request.expr },
	});
	expect(f.verify).toHaveBeenCalledWith(
		expect.objectContaining({
			grant: { resourceName: "first", allow: [] },
			port,
			scheduleId: "daily",
		}),
	);
	expect(await host.scheduler("second").cron(request)).toEqual({
		tag: "denied",
		val: "unsupported",
	});
	host.revoke();
	expect(await host.scheduler("first").cron(request)).toEqual({
		tag: "denied",
		val: "unavailable",
	});
	expect(cron).toHaveBeenCalledOnce();
});
