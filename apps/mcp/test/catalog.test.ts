import { createHoboCli } from "@hobo/commands";
import { expect, it, vi } from "vitest";
import { parseObservationPage } from "../src/_generated/cue/mcp_observations/parse.js";
import { createGovernanceProjections } from "../src/catalog.js";
import { restrictMonitoring } from "../src/monitoring.js";
import { createHoboMcpServer } from "../src/server.js";
import { authGranting } from "./helpers.js";

function observer(tenant = "acme") {
	return restrictMonitoring(
		authGranting(
			[
				"governance-policies",
				"governance-evaluate",
				"governance-denials",
				"governance-approvals",
				"governance-health",
				"governance-violations",
				"governance-drift",
				"governance-budget",
			],
			{ tenant },
		),
		{
			camp: "prod",
			cwd: "/yard",
			version: "snapshot",
			profile: "governance-observer",
			isCurrent: () => true,
		},
	);
}
it("projects a scoped snapshot without returning policy contents, release details or principals", async () => {
	const auth = observer();
	const secret = "private-canary";
	const evaluate = vi.fn(() => ({
		decision: { effect: "deny", reason: secret },
	}));
	const policy = vi.fn(async () => ({
		id: secret,
		version: "1",
		rules: Array.from({ length: 26 }, (_, i) => ({ id: secret + i })),
	}));
	const projections = createGovernanceProjections(auth, {
		observedAtMs: 2000,
		policy,
		evaluate,
		decisions: async () => [
			{
				effect: "deny",
				decidedAt: new Date(123).toISOString(),
				decisionId: secret,
				reason: secret,
			},
			{
				effect: "allow",
				decidedAt: new Date(124).toISOString(),
				decisionId: "2",
			},
		],
		approvals: async () => [
			{ status: "pending", requestedAtMs: 5, requestId: secret },
		],
		health: async () => ({ health: "healthy", releaseId: secret }),
		drift: async () => ({ resources: [secret] }),
		compliance: async () => ({ state: "noncompliant", findings: [secret] }),
		measures: async () => ({ overCost: null, overWait: false }),
	});
	const server = createHoboMcpServer({ cli: createHoboCli(), projections });
	const read = async (name: string, args: string[] = []) =>
		parseObservationPage(
			(await server.callTool(`governance-${name}`, { args }, auth)).output,
		);
	expect(
		(await server.callTool("governance-policies", {}, observer("other"))).ok,
	).toBe(false);
	expect(policy).not.toHaveBeenCalled();
	const page = await read("policies");
	expect(page.rows).toHaveLength(25);
	expect((await read("policies", [page.cursor ?? ""])).rows).toHaveLength(1);
	expect(evaluate).not.toHaveBeenCalled();
	const pages = await Promise.all(
		[
			"evaluate",
			"denials",
			"approvals",
			"health",
			"drift",
			"violations",
			"budget",
		].map((name) => read(name)),
	);
	expect(pages.map((p) => p.rows?.map((r) => r.state))).toEqual([
		["denied"],
		["denied"],
		["pending"],
		["healthy"],
		["unhealthy"],
		["unhealthy"],
		["unknown"],
	]);
	expect(pages[2]?.rows?.[0]?.observedAtMs).toBe(5);
	expect(JSON.stringify([page, pages])).not.toContain(secret);
	expect(evaluate).toHaveBeenCalledTimes(1);
});
it("never falls back to permissive evaluation or infers health from missing observations", async () => {
	const auth = observer();
	const evaluate = vi.fn(() => ({ decision: { effect: "allow" } }));
	const projections = createGovernanceProjections(auth, {
		observedAtMs: 10,
		policy: async () => undefined,
		evaluate,
		drift: async () => undefined,
	});
	const server = createHoboMcpServer({ cli: createHoboCli(), projections });
	expect((await server.callTool("governance-evaluate", {}, auth)).ok).toBe(
		false,
	);
	expect(evaluate).not.toHaveBeenCalled();
	expect(
		parseObservationPage(
			(await server.callTool("governance-drift", {}, auth)).output,
		).rows?.[0]?.state,
	).toBe("unknown");
	expect(server.authorizedTools(auth)).not.toContain("governance-budget");
});

it("rejects a changed policy list before continuing a previous page", async () => {
	const auth = observer();
	const rules = Array.from({ length: 26 }, (_, i) => ({ id: String(i) }));
	const projections = createGovernanceProjections(auth, {
		observedAtMs: 1,
		policy: async () => ({ id: "policy", version: "1", rules }),
	});
	const server = createHoboMcpServer({ cli: createHoboCli(), projections });
	const first = await server.callTool("governance-policies", {}, auth);
	const { cursor } = parseObservationPage(first.output);
	rules.reverse();
	expect(
		(
			await server.callTool(
				"governance-policies",
				{ args: [cursor ?? ""] },
				auth,
			)
		).code,
	).toBe("MCP_INVALID_PROJECTION");
});
