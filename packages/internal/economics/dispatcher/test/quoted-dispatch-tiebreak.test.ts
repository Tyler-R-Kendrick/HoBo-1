import { describe, expect, it } from "vitest";
import { decideQuotedDispatch } from "../src/quoted-dispatch.js";
import { zeroCostCommitmentDispatchScenario } from "./quoted-dispatch-fixtures.js";

describe("quoted dispatcher tie-break (§10.11 / §7.4)", () => {
	it("10.11 prefers sooner projected waste expiry among zero incremental ties", () => {
		const decision = decideQuotedDispatch({
			dispatchId: "dispatch-tie",
			category: "runner",
			candidates: [
				{
					providerId: "provider-later",
					scenario: zeroCostCommitmentDispatchScenario(
						"provider-later",
						"2026-01-31T23:59:59Z",
					),
				},
				{
					providerId: "provider-sooner",
					scenario: zeroCostCommitmentDispatchScenario(
						"provider-sooner",
						"2026-01-15T00:00:00Z",
					),
				},
			],
		});
		expect(decision.ok).toBe(true);
		if (!decision.ok) return;
		expect(decision.selectedProvider).toBe("provider-sooner");
	});
});
