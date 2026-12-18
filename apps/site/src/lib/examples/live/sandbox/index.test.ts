import { describe, expect, it } from "vitest";
import { runWorkload } from "../worker.js";
import { runSandbox } from "./index.js";
import { SANDBOX_PROVIDERS } from "./providers.js";
import { chooseSandbox } from "./route.js";

const sample = "3 orders, $39 total";
const agentId = "ab12cd34ef";
const boatId = "bx_23456789";
const e2bId = "i3mrqg9kvwvvfkn71izl6";
const keys = { e2b: "e-test", boat: "b-test", agent37: "a-test" };

function script(...steps: Response[]) {
	const calls: Request[] = [];
	const send: typeof fetch = async (url, init) => {
		calls.push(new Request(url, init));
		const response = steps.shift();
		if (!response) throw new Error("No response");
		return response;
	};
	return { send, calls };
}

describe("sandbox routing", () => {
	it("uses the same fractional limits during selection and execution", async () => {
		const vms = SANDBOX_PROVIDERS.filter((p) => p.kind === "vm");
		expect(chooseSandbox(vms, 0.03).id).toBe("boat");
		expect(() => chooseSandbox(vms, 0.0299)).toThrow(/budget/);
		expect(chooseSandbox(SANDBOX_PROVIDERS, 0.02).id).toBe("agent37");
		const { send, calls } = script();
		await expect(
			runSandbox({ kind: "vm", keys, budgetCents: 0.02 }, send),
		).rejects.toThrow(/budget/);
		expect(calls).toHaveLength(0);
		await expect(
			runWorkload("sandbox", { kind: "vm", cents: 0.02, boat: keys.boat }),
		).rejects.toThrow(/budget/);
		for (const cents of [0.00001, -1, 101, "0.03"]) {
			await expect(
				runWorkload("sandbox", { kind: "vm", cents }),
			).rejects.toThrow(/limit/);
		}
	});
	it("uses HoBo to switch away from a more expensive first choice", () => {
		const providers = [...SANDBOX_PROVIDERS].reverse();
		expect(chooseSandbox(providers, 1).id).toBe("agent37");
		expect(() => chooseSandbox(providers, 0)).toThrow(/budget/i);
	});

	it("runs one calculation on the least expensive connected provider and checks deletion", async () => {
		const { send, calls } = script(
			Response.json({ id: agentId, status: "running" }, { status: 201 }),
			Response.json({ exit_code: 0, stdout: sample + "\n" }),
			Response.json({ id: agentId, deleted: true }),
		);
		const result = await runSandbox({ kind: "any", keys }, send);
		expect(result).toMatchObject({
			provider: "agent37",
			output: sample,
			id: agentId,
			cleanup: "deleted",
		});
		expect(calls.map((c) => c.method)).toEqual(["POST", "POST", "DELETE"]);
		expect(calls[0]?.headers.get("authorization")).toBe("Bearer a-test");
		expect(calls[0]?.headers.get("idempotency-key")).toBeTruthy();
		expect(await calls[0]?.json()).toMatchObject({
			auto_sleep: true,
			idle_timeout_seconds: 300,
		});
		expect(calls[1]?.url).toBe(
			"https://sandbox.agent37.app/v1/instances/ab12cd34ef/exec",
		);
		expect(calls[1]?.headers.get("x-agent37-key")).toBe("a-test");
		expect(await calls[1]?.text()).toContain("sum(");
		expect(calls[2]?.url).toBe(
			"https://api.agent37.com/v1/instances/ab12cd34ef",
		);
		expect(calls.every((c) => c.redirect === "error")).toBe(true);
	});

	it("requires a VM when requested, distinguishing Boat’s pending deletion", async () => {
		const { send, calls } = script(
			Response.json({ ok: true, sandbox: { id: boatId } }, { status: 202 }),
			Response.json({ ok: true, exitCode: 0, stdout: sample }),
			Response.json({ ok: true, operation: { id: "op_123" } }, { status: 202 }),
		);
		expect(await runSandbox({ kind: "vm", keys }, send)).toMatchObject({
			provider: "boat",
			kind: "vm",
			output: sample,
			cleanup: "requested",
		});
		expect(await calls[0]?.json()).toMatchObject({
			ttlSeconds: 60,
			type: "small",
		});
		expect(calls[1]?.url).toBe(
			"https://boat.dev/api/v1/sandboxes/bx_23456789/commands",
		);
		expect(calls[2]?.headers.get("x-ascii-confirm-delete")).toBe(boatId);
		expect(
			calls.every((c) => c.headers.get("authorization") === "Bearer b-test"),
		).toBe(true);
	});

	it("reroutes a refused VM to E2B, with sandbox-scoped credentials only at the interpreter", async () => {
		const { send, calls } = script(
			new Response("auth failed", { status: 403 }),
			Response.json(
				{
					sandboxID: e2bId,
					envdAccessToken: "env",
					trafficAccessToken: "traffic",
				},
				{ status: 201 },
			),
			new Response(
				'{"type":"stdout","text":"3 orders, "}\n{"type":"stdout","text":"$39 total"}\n',
			),
			new Response(null, { status: 204 }),
		);
		expect(await runSandbox({ kind: "vm", keys }, send)).toMatchObject({
			provider: "e2b",
			kind: "vm",
			output: sample,
			cleanup: "deleted",
		});
		expect(calls[1]?.headers.get("x-api-key")).toBe("e-test");
		expect(calls[2]?.headers.get("x-api-key")).toBeNull();
		expect(calls[2]?.headers.get("x-access-token")).toBe("env");
		expect(calls[2]?.headers.get("e2b-traffic-access-token")).toBe("traffic");
		expect(calls[2]?.headers.get("e2b-sandbox-id")).toBe(e2bId);
		expect(calls[3]?.url).toBe("https://api.e2b.app/sandboxes/" + e2bId);
	});

	it("cannot forward interpreter tokens to a host returned outside E2B", async () => {
		const { send, calls } = script(
			Response.json(
				{
					sandboxID: e2bId,
					envdAccessToken: "env",
					trafficAccessToken: "traffic",
					domain: "e2b.app.example.org",
				},
				{ status: 201 },
			),
			new Response(null, { status: 204 }),
		);
		await expect(
			runSandbox({ kind: "vm", keys: { e2b: "e-test" } }, send),
		).rejects.toThrow(/verify/);
		expect(calls.map((c) => c.method)).toEqual(["POST", "DELETE"]);
		expect(calls.every((c) => new URL(c.url).host === "api.e2b.app")).toBe(
			true,
		);
	});

	it("treats a non-confirmation as an open cleanup obligation even after a successful calculation", async () => {
		const { send } = script(
			Response.json({ id: agentId, status: "running" }, { status: 201 }),
			Response.json({ exit_code: 0, stdout: sample }),
			Response.json({ id: "other", deleted: true }),
		);
		expect(await runSandbox({ kind: "container", keys }, send)).toMatchObject({
			provider: "agent37",
			id: agentId,
			output: sample,
			cleanup: "unconfirmed",
		});
	});

	it("rejects missing matches and overspend before any creation", async () => {
		const { send, calls } = script();
		await expect(
			runSandbox({ kind: "any", keys, budgetCents: 0 }, send),
		).rejects.toThrow(/budget/i);
		await expect(
			runSandbox({ kind: "vm", keys: { agent37: "abc" } }, send),
		).rejects.toThrow(/key/i);
		expect(calls).toHaveLength(0);
	});

	it("does not repeat uncertain creates or expose upstream data", async () => {
		for (const response of [
			new Response("a-test", { status: 502 }),
			Response.json({ id: "../existing" }),
		]) {
			const { send, calls } = script(response);
			await expect(runSandbox({ kind: "any", keys }, send)).rejects.toThrow(
				/dashboard/,
			);
			expect(calls).toHaveLength(1);
		}
	});

	it("cleans up failed execution, rejects mismatched output and reports failed cleanup", async () => {
		for (const result of [
			{ exit_code: 1, stdout: sample },
			{ exit_code: 0, stdout: "bad output" },
		]) {
			const { send, calls } = script(
				Response.json({ id: agentId, status: "running" }, { status: 201 }),
				Response.json(result),
				new Response("failed", { status: 503 }),
			);
			await expect(runSandbox({ kind: "any", keys }, send)).rejects.toThrow(
				/ab12cd34ef.*dashboard/,
			);
			expect(calls).toHaveLength(3);
			expect(calls[2]?.method).toBe("DELETE");
		}
	});
});
