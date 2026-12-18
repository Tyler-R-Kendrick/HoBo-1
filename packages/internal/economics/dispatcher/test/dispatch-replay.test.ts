import { describe, expect, it } from "vitest";
import {
	createDispatcherRegistry,
	decideDispatch,
	replayDispatchDecision,
} from "../src/dispatcher.js";

describe("dispatch replay", () => {
	it("reproduces the complete decision event for the same ledger and objective", () => {
		const decision = decideDispatch({
			registry: createDispatcherRegistry([
				{
					id: "github",
					providerId: "github",
					category: "runner",
					listUnitCost: 0.03,
					switchingCost: 0.01,
				},
				{
					id: "self-hosted",
					providerId: "self-hosted",
					category: "runner",
					listUnitCost: 0.01,
				},
			]),
			category: "runner",
			dispatchId: "dispatch-example",
			objective: "maximize-credits",
			units: 5,
			incumbentProviderId: "github",
			reservationId: "reservation-example",
			ledgerView: {
				view: "CreditLedgerView",
				seq: 91,
				digest:
					"sha256:1111111111111111111111111111111111111111111111111111111111111111",
				asOf: "2026-06-27T00:00:00.000Z",
				accounts: [
					{
						providerId: "github",
						dimension: "runner.minutes",
						currency: "USD",
						listUnitCost: 0.03,
						freeHeadroom: 10,
						rateHeadroom: 100,
						concurrencyHeadroom: 2,
						budgetCap: 10,
						spendToDate: 1,
						credits: [
							{
								creditId: "github-free",
								freeHeadroom: 10,
								expiresAt: "2026-07-01T00:00:00.000Z",
							},
						],
					},
					{
						providerId: "self-hosted",
						dimension: "runner.minutes",
						currency: "USD",
						listUnitCost: 0.01,
						freeHeadroom: 0,
						rateHeadroom: 100,
						concurrencyHeadroom: 4,
						budgetCap: 10,
						spendToDate: 0,
						credits: [],
					},
				],
			},
		});

		expect(replayDispatchDecision(decision.replayInput).dispatchEvent).toEqual(
			decision.dispatchEvent,
		);
	});

	it("keeps reservation history out of replay inputs while retaining the original balance identity", () => {
		const ledgerView = {
			view: "CreditLedgerView",
			seq: 1,
			accounts: [{ providerId: "runner", dimension: "runner.minutes" }],
			reservations: [
				{
					reservationId: "prior",
					providerId: "runner",
					dimension: "runner.minutes",
					units: 1,
					expectedSeq: 0,
					committedSeq: 1,
					status: "pending",
				},
			],
		};
		const decision = decideDispatch({
			registry: createDispatcherRegistry([
				{ providerId: "runner", category: "runner", listUnitCost: 1 },
			]),
			category: "runner",
			dispatchId: "pending-reservation",
			ledgerView,
		});
		expect(decision.replayInput.ledgerView.reservations).toEqual([]);
		expect(replayDispatchDecision(decision.replayInput).dispatchEvent).toEqual(
			decision.dispatchEvent,
		);
	});
});
