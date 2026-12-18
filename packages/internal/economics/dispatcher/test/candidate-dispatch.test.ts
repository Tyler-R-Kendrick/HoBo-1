import assert from "node:assert/strict";
import { test } from "vitest";
import {
	createDispatcherRegistry,
	decideCandidateDispatch,
	decideDispatch,
} from "../src/dispatcher.js";

const candidates = [
	{
		id: "backend:vercel",
		providerId: "backend:vercel",
		category: "traffic-backend" as const,
		listUnitCost: 0.05,
		switchingCost: 0,
	},
	{
		id: "backend:lakebed",
		providerId: "backend:lakebed",
		category: "traffic-backend" as const,
		listUnitCost: 0.01,
		switchingCost: 0,
	},
];
const request = {
	category: "traffic-backend",
	dispatchId: "route:checkout:r1",
	units: 100,
	ledgerView: { view: "CreditLedgerView", seq: 0, accounts: [] },
	incumbentProviderId: "backend:vercel",
};

test("candidate dispatch decides exactly as a dispatch over the registered candidates", () => {
	const decision = decideCandidateDispatch({ ...request, candidates });

	assert.deepEqual(
		decision,
		decideDispatch({
			...request,
			registry: createDispatcherRegistry(candidates),
		}),
	);
	assert.equal(decision.ok, true);
	assert.equal(decision.ok && decision.selectedProvider, "backend:lakebed");
});

test("candidate dispatch refuses duplicate candidates like the registry", () => {
	assert.throws(
		() =>
			decideCandidateDispatch({
				...request,
				candidates: [...candidates, candidates[0]],
			}),
		/duplicate dispatcher provider/u,
	);
});
