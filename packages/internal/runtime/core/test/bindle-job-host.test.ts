import { expect, it, vi } from "vitest";
import { createBindleJobWitHost } from "../src/bindle-job-host.js";

const graph = {
	bindleName: "shop",
	applicationName: "web",
	resources: {
		web: {
			name: "web",
			kind: "web",
			declaredAllow: [],
			dependsOn: ["job", "job"],
		},
		first: {
			name: "first",
			kind: "job",
			declaredAllow: ["submit"],
			dependsOn: [],
		},
		second: {
			name: "second",
			kind: "job",
			declaredAllow: ["submit"],
			dependsOn: [],
		},
	},
	edges: [
		{ from: "web", to: "first" },
		{ from: "web", to: "second" },
	],
};
const request = {
	attemptId: "attempt_1234567890123456",
	payload: new Uint8Array([5]),
};
function fixture() {
	const first = {
		submit: vi.fn(async () => ({
			status: "accepted" as const,
			attemptId: request.attemptId,
			receipt: "first",
		})),
	};
	const second = {
		submit: vi.fn(async () => ({
			status: "accepted" as const,
			attemptId: request.attemptId,
			receipt: "second",
		})),
	};
	const bindings = [
		{ resourceName: "first", port: first, maxInFlight: 1, timeoutMs: 100 },
		{ resourceName: "second", port: second, maxInFlight: 1, timeoutMs: 100 },
	] as const;
	const verify = vi.fn(() => true);
	return { first, second, bindings, verify };
}
it("routes each named job through its matching grant and provider port", async () => {
	const f = fixture();
	const host = createBindleJobWitHost(graph, f.bindings, { verify: f.verify });
	expect(await host.job("first").submit(request)).toEqual({
		tag: "accepted",
		val: { attemptId: request.attemptId, receipt: "first" },
	});
	expect(await host.job("second").submit(request)).toEqual({
		tag: "accepted",
		val: { attemptId: request.attemptId, receipt: "second" },
	});
	expect(f.verify).toHaveBeenCalledWith(
		expect.objectContaining({
			bindleName: "shop",
			applicationName: "web",
			grant: { resourceName: "first", allow: ["submit"] },
			port: f.first,
		}),
	);
	expect(() => host.job("missing")).toThrow();
	host.revoke();
	expect(await host.job("first").submit(request)).toEqual({
		tag: "rejected",
		val: "unauthorized",
	});
	expect(f.first.submit).toHaveBeenCalledOnce();
});
it("rejects missing, duplicated, aliased, and unsupported resource bindings", () => {
	const f = fixture();
	expect(() =>
		createBindleJobWitHost(graph, f.bindings.slice(0, 1), { verify: f.verify }),
	).toThrow();
	expect(() =>
		createBindleJobWitHost(graph, [f.bindings[0], f.bindings[0]], {
			verify: f.verify,
		}),
	).toThrow();
	expect(() =>
		createBindleJobWitHost(
			graph,
			[f.bindings[0], { ...f.bindings[1], port: f.first }],
			{ verify: f.verify },
		),
	).toThrow();
	expect(() =>
		createBindleJobWitHost(
			{
				...graph,
				resources: {
					...graph.resources,
					first: { ...graph.resources.first, declaredAllow: ["delete"] },
				},
			},
			f.bindings,
			{ verify: f.verify },
		),
	).toThrow();
});
it("rejects asynchronous authority before contacting a provider", async () => {
	const f = fixture();
	const verify = vi.fn().mockRejectedValue(new Error("unavailable"));
	const host = createBindleJobWitHost(graph, f.bindings, { verify });
	expect(await host.job("first").submit(request)).toEqual({
		tag: "rejected",
		val: "unauthorized",
	});
	expect(await host.job("second").submit(request)).toEqual({
		tag: "rejected",
		val: "unauthorized",
	});
	expect(verify).toHaveBeenCalledOnce();
	expect(f.first.submit).not.toHaveBeenCalled();
});
