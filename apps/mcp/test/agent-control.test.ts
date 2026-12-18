import { createHoboCli } from "@hobo/commands";
import { expect, it, vi } from "vitest";
import type {
	AgentControlHost,
	AgentControlLease,
} from "../src/agent-control.js";
import { createHoboMcpServer } from "../src/server.js";
import { authGranting } from "./helpers.js";

function scenario(limited = false) {
	const digest = "a".repeat(64);
	const name = "agent-cancel";
	const grant = authGranting([name], { subject: "spiffe://acme/reviewer" });
	const auth = {
		...grant,
		principal: { kind: "user", id: "oncall" },
		scope: [
			...grant.scope,
			{ port: "hobo:agent-control", resource: digest, verbs: ["cancel"] },
		],
	};
	const current = vi.fn(() => true);
	const consumeOnce = vi.fn(async () => false).mockResolvedValueOnce(true);
	const interrupt = vi.fn(async () => {});
	const lease: AgentControlLease = {
		action: "cancel",
		tenant: auth.tenant,
		subject: auth.subject,
		reviewer: "oncall",
		owner: "author",
		agent: "agent",
		expiresAtMs: 100,
		digest,
		current,
		consumeOnce,
		interrupt,
	};
	const controls: AgentControlHost = {
		current,
		withExclusiveLease: (_auth, _action, _digest, _signal, use) => use(lease),
	};
	const run = vi.fn(async () => ({ exitCode: 0, stdout: "{}", stderr: "" }));
	const server = createHoboMcpServer({
		cli: { ...createHoboCli(), run },
		controls,
		rateLimit: limited
			? { capacity: 1, refillTokens: 1, refillIntervalMs: 1000 }
			: undefined,
		clock: () => 20,
	});
	const input = { args: [digest] };
	return {
		name,
		digest,
		auth,
		current,
		consumeOnce,
		lease,
		interrupt,
		server,
		run,
		input,
	};
}
it("requires a live human with matching tool, revision scope and independent review lease", async () => {
	const { name, digest, auth, lease, interrupt, server, run, input } =
		scenario();
	expect(server.authorizedTools(auth)).toEqual([name]);
	for (const other of [
		{ ...auth, tenant: "other" },
		{ ...auth, principal: { kind: "agent", id: "oncall" } },
		{
			...auth,
			principal: {
				...auth.principal,
				delegatedBy: { kind: "user", id: "another" } as const,
			},
		},
		{ ...auth, scope: auth.scope.slice(0, 1) },
	]) {
		expect((await server.callTool(name, input, other)).ok).toBe(false);
	}
	for (const bad of [
		{ args: ["b".repeat(64)] },
		{ ...input, camp: "test" },
		{ args: [digest, "--force"] },
	]) {
		expect((await server.callTool(name, bad, auth)).ok).toBe(false);
	}
	for (const change of [
		{ owner: "oncall" },
		{ agent: auth.subject },
		{ expiresAtMs: 20 },
		{ digest: "b".repeat(64) },
		{ action: "resume" },
	]) {
		const old = { ...lease };
		Object.assign(lease, change);
		expect((await server.callTool(name, input, auth)).ok).toBe(false);
		Object.assign(lease, old);
	}
	expect(interrupt).not.toHaveBeenCalled();
	const results = await Promise.all(
		[1, 2].map(() =>
			server.callTool(name, input, auth, { correlationId: "cancel-request" }),
		),
	);
	expect(results.filter((x) => x.ok)).toHaveLength(1);
	expect(interrupt).toHaveBeenCalledTimes(1);
	expect(run).not.toHaveBeenCalled();
	const events = server
		.getAuditEvents()
		.filter((x) => x.correlationId === "cancel-request");
	expect(events.map((x) => x.data.effect).sort()).toEqual(["allow", "deny"]);
	expect(JSON.stringify(events)).not.toContain(digest);
});
it("rechecks revocation before dispatch and withholds uncertain receipts", async () => {
	const { name, auth, input, server, current, lease, interrupt } = scenario();
	Object.assign(lease, {
		consumeOnce: async () => {
			current.mockReturnValue(false);
			return true;
		},
	});
	expect((await server.callTool(name, input, auth)).ok).toBe(false);
	expect(interrupt).not.toHaveBeenCalled();
	expect(server.listTools(auth)).toEqual([]);
	const fresh = scenario();
	fresh.interrupt.mockRejectedValueOnce(new Error("private"));
	const result = await fresh.server.callTool(name, input, auth);
	expect(result.code).toBe("MCP_CONTROL_UNCERTAIN");
	expect(JSON.stringify(result)).not.toContain("private");
});

it("throttles repeated controls before opening another review lease", async () => {
	const { server, name, input, auth, consumeOnce } = scenario(true);
	expect((await server.callTool(name, input, auth)).ok).toBe(true);
	expect((await server.callTool(name, input, auth)).status).toBe("throttled");
	expect(consumeOnce).toHaveBeenCalledTimes(1);
});
