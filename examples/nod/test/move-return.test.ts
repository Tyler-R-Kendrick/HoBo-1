import { expect, it } from "vitest";
import { reviewMoveReturn } from "../src/move-return.mts";

const baseline = `sha256:${"a".repeat(64)}`;
const latest = `sha256:${"b".repeat(64)}`;

it("allows source review only when no destination write occurred and the source matches", () => {
	const evidence = {
		fenced: true,
		destinationWrites: "none",
		lastCommitted: baseline,
		sourceSnapshot: baseline,
	};
	expect(reviewMoveReturn(evidence)).toEqual({
		action: "review-source-return",
		lastCommitted: baseline,
	});
	expect(reviewMoveReturn({ ...evidence, fenced: false })).toMatchObject({
		action: "hold",
		reason: "writers-not-fenced",
	});
	expect(
		reviewMoveReturn({ ...evidence, destinationWrites: "unknown" }).action,
	).toBe("hold");
});

it("never proposes the old source after a destination write and keeps retries deterministic", () => {
	const evidence = {
		fenced: true,
		destinationWrites: "observed",
		lastCommitted: latest,
		sourceSnapshot: baseline,
	};
	expect(reviewMoveReturn(evidence).action).toBe("hold");
	expect(
		reviewMoveReturn({ ...evidence, destinationSnapshot: baseline }).action,
	).toBe("hold");
	const verified = { ...evidence, destinationSnapshot: latest };
	const expected = {
		action: "review-destination-recovery",
		lastCommitted: latest,
	};
	expect(reviewMoveReturn(verified)).toEqual(expected);
	expect(reviewMoveReturn(verified)).toEqual(expected);
});
