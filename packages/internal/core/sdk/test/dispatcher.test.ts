import path from "node:path";
import { fileURLToPath } from "node:url";
import { decideDispatch } from "@hobo/economics-dispatcher";
import { describeConcern } from "@hobo/testing-contract-harness";
import { describe, expect, it } from "vitest";
import * as sdkDispatcher from "../src/dispatcher.js";
import { dispatcher, runner } from "../src/dispatcher.js";
import { DISPATCHER_DECLARATION_SCHEMA } from "../src/schema.js";

const dir = path.dirname(fileURLToPath(import.meta.url));

describeConcern("runner", {
	subject: () => runner,
	cases: path.join(dir, "runner.cases.jsonl"),
});

describeConcern("dispatcher", {
	subject: () => sdkDispatcher,
	cases: path.join(dir, "dispatcher.cases.jsonl"),
});

describe("the declaration the engine actually consumes", () => {
	it("feeds decideDispatch and records dispatch.Decided", () => {
		const fleet = dispatcher({ objective: "min-cost" }, [
			runner.selfHosted({ behind: "relay" }),
			runner.hosted({ id: "runner.custom" }, { listUnitCost: 2 }),
			runner.hosted({ id: "runner.build" }, { listUnitCost: 3 }),
			runner.hosted({ id: "runner.compute" }, { listUnitCost: 4 }),
		]);
		const decision = decideDispatch({
			category: "runner",
			objective: fleet.engineObjective,
			dispatchId: "ci-job-1",
			registry: fleet.registry,
			ledgerView: { view: "CreditLedgerView", seq: 0, accounts: [] },
		});
		expect(fleet.schema).toBe(DISPATCHER_DECLARATION_SCHEMA);
		expect(fleet.engineObjective).toBe("maximize-credits");
		expect(Object.isFrozen(fleet.runners)).toBe(true);
		expect(fleet.registry.records).toHaveLength(4);
		expect(fleet.registry.byCategory.get("runner")).toHaveLength(4);

		expect(decision.ok).toBe(true);
		expect(decision.selectedProvider).toBe("runner.self-hosted");
		expect(decision.dispatchEvent.type).toBe("dispatch.Decided");
		expect(
			decision.dispatchEvent.data.candidates.map(
				(candidate: { provider: string }) => candidate.provider,
			),
		).toContain("runner.custom");
	});
});
