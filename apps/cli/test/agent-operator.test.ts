import { expect, it, vi } from "vitest";
import {
	agentAutonomy,
	createAgentOperator,
	type OperatorPorts,
	operatorDigest,
} from "../src/agent-operator.js";

const run = {
	agent: "agent",
	owner: "owner",
	run: "run",
	tenant: "tenant",
	environment: "prod",
	target: "previous",
	revision: "current",
	policyDigest: "p",
	evidence: "e",
	expiresAtMs: 120,
};
const grant = {
	...run,
	role: "sre",
	action: "reverse",
	ceiling: "apply",
	opensAtMs: 90,
	closesAtMs: 115,
	remaining: 1,
	nextAllowedMs: 99,
	confident: true,
	reversalTested: true,
	verifiedIndependently: true,
} as const;
const proposal = {
	action: "reverse",
	campId: "prod",
	current: "current",
	predecessor: "previous",
	evidence: "e",
	policyDigest: "p",
	expiresAtMs: 120,
};
const context = {
	tenant: "tenant",
	principal: { kind: "agent", id: "agent" },
	now: () => 100,
} as const;
function setup(
	action: "reverse" | "cancel" | "resume" | "publish-review" = "reverse",
	subject = "reviewer",
) {
	const digest = operatorDigest(run, action);
	const caller = {
		tenant: run.tenant,
		subject,
		principal: { kind: "user", id: subject },
		scope: [{ port: "hobo:agent-control", resource: digest, verbs: [action] }],
	};
	const current = vi.fn(() => true);
	const interrupt = vi.fn(async () => {});
	const consumeOnce = vi.fn(async () => false).mockResolvedValueOnce(true);
	const lease = {
		run,
		grant:
			action === "publish-review"
				? { ...grant, action, role: "ci-publisher" as const, confident: true }
				: { ...grant, confident: true },
		reviewer: { caller, digest, expiresAtMs: 110, current },
		consumeOnce,
		current,
	};
	const ports: OperatorPorts = {
		now: context.now,
		withExclusiveLease: async (_run, fn) => fn(lease),
		interrupt,
	};
	const operator = createAgentOperator(ports);
	const apply = vi.fn(async () => "requested");
	return {
		operator,
		reverse: operator.reversal(run.run),
		apply,
		consumeOnce,
		current,
		interrupt,
		lease,
	};
}
it("enforces role, action, maintenance, budget, tested recovery and confidence ceilings", () => {
	expect(agentAutonomy(grant, "reverse", 100)).toBe("apply");
	expect(agentAutonomy({ ...grant, ceiling: "suggest" }, "reverse", 100)).toBe(
		"suggest",
	);
	for (const change of [
		{ role: "ci-publisher" },
		{ role: "observer" },
		{ role: "ci-queue" },
		{ nextAllowedMs: 101 },
		{ remaining: 0 },
		{ confident: false },
		{ opensAtMs: 110 },
		{ closesAtMs: 100 },
		{ reversalTested: false },
		{ verifiedIndependently: false },
	] as const)
		expect(agentAutonomy({ ...grant, ...change }, "reverse", 100)).toBe(
			"observe",
		);
	expect(agentAutonomy(grant, "queue", 100)).toBe("observe");
});
it("limits reversal to one approved exact predecessor under a live lease", async () => {
	const { reverse, apply } = setup();
	for (const change of [
		{ policyDigest: "next" },
		{ predecessor: "other" },
		{ campId: "stage" },
		{ evidence: "stale" },
		{ action: "promote" },
	])
		expect(
			await reverse({ ...proposal, ...change }, context, apply),
		).toBeUndefined();
	expect(await reverse(proposal, context, apply)).toBe("requested");
	expect(await reverse(proposal, context, apply)).toBeUndefined();
	expect(apply).toHaveBeenCalledExactlyOnceWith({
		approvedBy: "reviewer",
		expiresAtMs: 110,
		evidence: "e",
	});
});
it("denies self approval and withdrawal during reservation", async () => {
	for (const subject of ["agent", "owner", "reviewer"]) {
		const { consumeOnce, reverse, apply, current } = setup("reverse", subject);
		consumeOnce.mockReset().mockImplementation(async () => {
			current.mockReturnValue(false);
			return true;
		});
		await reverse(proposal, context, apply);
		expect(apply).not.toHaveBeenCalled();
		expect(consumeOnce).toHaveBeenCalledTimes(subject === "reviewer" ? 1 : 0);
	}
});
it("allows independent emergency cancellation during loss of confidence while blocking resume", async () => {
	for (const action of ["cancel", "resume"] as const) {
		const { operator, interrupt, lease } = setup(action);
		lease.grant.confident = false;
		await operator.control(run.run, action);
		expect(interrupt).toHaveBeenCalledTimes(action === "cancel" ? 1 : 0);
	}
});

it("requires publication scope on the same repository and revision and refuses an expired decision", async () => {
	const { operator, apply, lease } = setup("publish-review");
	const request = {
		tenant: run.tenant,
		agent: run.agent,
		repository: run.target,
		revision: run.revision,
		evidence: run.evidence,
	};
	await operator.publish(run.run, "queue", request, apply);
	await operator.publish(
		run.run,
		"publish-review",
		{ ...request, repository: "other" },
		apply,
	);
	await operator.publish(
		run.run,
		"publish-review",
		{ ...request, revision: "other" },
		apply,
	);
	lease.reviewer.expiresAtMs = 100;
	await operator.publish(run.run, "publish-review", request, apply);
	expect(apply).not.toHaveBeenCalled();
	lease.reviewer.expiresAtMs = 110;
	await operator.publish(run.run, "publish-review", request, apply);
	expect(apply).toHaveBeenCalledExactlyOnceWith("reviewer", 110);
});
