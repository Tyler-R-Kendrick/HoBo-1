import { describe, expect, it } from "vitest";

import { DeliveryPolicyError, parseDeliveryPolicy } from "../src/index.js";

function codeOf(run: () => void): string {
	try {
		run();
	} catch (error) {
		if (error instanceof DeliveryPolicyError) return error.code;
		return `not-a-delivery-policy-error: ${String(error)}`;
	}
	return "no-error";
}

describe("parseDeliveryPolicy", () => {
	it("accepts wire spellings and defaults to manual synchronization", () => {
		expect(parseDeliveryPolicy({ reconciler_mode: "agent" })).toEqual({
			reconcilerMode: "agent",
			syncMode: "manual",
			prune: false,
		});
		expect(
			parseDeliveryPolicy({
				reconcilerMode: "publisher",
				publisher: { target: "flux", repository: "https://git.example/r" },
				sync_mode: "auto",
				prune: true,
			}),
		).toEqual({
			reconcilerMode: "publisher",
			publisher: { target: "flux", repository: "https://git.example/r" },
			syncMode: "auto",
			prune: true,
		});
	});

	it("rejects malformed policies with stable codes", () => {
		expect(codeOf(() => parseDeliveryPolicy([]))).toBe(
			"invalid-delivery-policy",
		);
		expect(
			codeOf(() =>
				parseDeliveryPolicy({ reconcilerMode: "agent", engine: "argo" }),
			),
		).toBe("invalid-delivery-policy");
		expect(
			codeOf(() =>
				parseDeliveryPolicy({ reconcilerMode: "agent", syncMode: "eager" }),
			),
		).toBe("invalid-sync-mode");
		expect(codeOf(() => parseDeliveryPolicy({ reconcilerMode: "push" }))).toBe(
			"invalid-reconciler-mode",
		);
		expect(
			codeOf(() => parseDeliveryPolicy({ reconcilerMode: "publisher" })),
		).toBe("publisher-required");
		expect(
			codeOf(() =>
				parseDeliveryPolicy({
					reconcilerMode: "agent",
					publisher: { target: "argo-cd" },
				}),
			),
		).toBe("publisher-mode-mismatch");
	});
});
