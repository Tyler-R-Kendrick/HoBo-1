import { create } from "@bufbuild/protobuf";
import { describe, expect, it, vi } from "vitest";
import { foldBudgetSignals } from "../../../economics/broker/src/budget-signals.js";
import { AccountStateSchema } from "../src/_generated/ci_pb.js";
import { createHostedCiBudgetRoutingBridge } from "../src/hosted-ci-routing.js";

const identity = {
	tenantId: "tenant-a",
	budgetId: "ci",
	periodId: "current",
	policyRevision: "r1",
};
const budgetPolicy = {
	schemaVersion: "hobo.budget-policy/v1",
	tenantId: identity.tenantId,
	budgetId: identity.budgetId,
	periodId: identity.periodId,
	revision: identity.policyRevision,
	workloads: ["ci"],
	currency: "USD",
	limitMicros: 100_000_000,
	objective: "min-cost",
	enforcement: "conservative",
	periodKind: "manual",
	constraints: [],
};
const [, crossing] = foldBudgetSignals(
	[{ type: "meter.UsageRecorded", data: { ...identity, costUsd: 100 } }],
	{ budgetUsd: 100, identity },
).signals;
if (!crossing) throw new Error("missing broker crossing");
const wire = JSON.stringify(crossing);

function setup(active = budgetPolicy) {
	const state = create(AccountStateSchema, {
		revision: 1,
		account: { id: "account-a", budgetPolicy: active },
	});
	const client = {
		getSignalState: vi.fn(async () => state),
		publishBudgetSignal: vi.fn(async () =>
			create(AccountStateSchema, { ...state, revision: 2 }),
		),
	};
	const bridge = createHostedCiBudgetRoutingBridge({
		accountId: "account-a",
		tenantId: "tenant-a",
		client,
	});
	return { bridge, client, state };
}

describe("Station CI budget signal delivery", () => {
	it("publishes the Broker crossing against the current revision", async () => {
		const { bridge, client } = setup();
		expect(await bridge.accept(wire)).toEqual({ changed: true, revision: 2 });
		expect(client.publishBudgetSignal).toHaveBeenCalledWith(
			expect.objectContaining({ type: crossing.type }),
			{ revision: 1 },
		);
	});
	it("rejects a foreign tenant before reading and an unscoped recovery before writing", async () => {
		const { bridge, client } = setup();
		await expect(
			bridge.accept(
				JSON.stringify({
					...crossing,
					data: { ...crossing.data, tenantId: "other" },
				}),
			),
		).rejects.toThrow(/foreign/);
		expect(client.getSignalState).not.toHaveBeenCalled();
		await expect(
			bridge.accept(
				JSON.stringify({
					...crossing,
					type: "budget.Recovered",
					data: {
						...crossing.data,
						identity: undefined,
						netSpentUsd: 0,
						crossed: false,
					},
				}),
			),
		).rejects.toThrow();
		expect(client.publishBudgetSignal).not.toHaveBeenCalled();
	});
	it("rechecks the budget scope on a revision conflict so a retry cannot reach a new period", async () => {
		const { bridge, client, state } = setup();
		client.publishBudgetSignal.mockRejectedValueOnce(
			Object.assign(new Error("conflict"), { status: 409 }),
		);
		const next = create(AccountStateSchema, {
			revision: 2,
			account: {
				id: "account-a",
				budgetPolicy: { ...budgetPolicy, periodId: "next" },
			},
		});
		client.getSignalState
			.mockResolvedValueOnce(state)
			.mockResolvedValueOnce(next);
		await expect(bridge.accept(wire)).rejects.toThrow(/identity/);
		expect(client.publishBudgetSignal).toHaveBeenCalledTimes(1);
	});
	it("propagates an exhausted revision conflict retry budget", async () => {
		const { bridge, client } = setup();
		client.publishBudgetSignal.mockRejectedValue(
			Object.assign(new Error("conflict"), { status: 409 }),
		);
		await expect(bridge.accept(wire)).rejects.toThrow(/conflict/);
		expect(client.getSignalState).toHaveBeenCalledTimes(5);
	});
});
