import { describe, expect, it } from "vitest";
import {
	choosePersistence,
	confirmCheck,
	readinessSections,
	reviewProgress,
	startReview,
} from "./readiness.js";

const ids = readinessSections.flatMap(({ checks }) =>
	checks.map(({ id }) => id),
);

function confirmAll(review: ReturnType<typeof startReview>) {
	return ids.reduce((current, id) => confirmCheck(current, id, true), review);
}

describe("manual production review", () => {
	it("keeps the decision open until the owner knows where data lives", () => {
		const review = startReview();
		expect(reviewProgress(review)).toEqual({
			next: "persistence",
			total: 9,
			verified: 0,
		});
		for (const pending of [review, choosePersistence(review, "unsure")]) {
			const attempted = confirmAll(pending);
			expect(reviewProgress(attempted).next).toBe("persistence");
			expect(reviewProgress(choosePersistence(attempted, "yes")).next).toBe(
				"backup",
			);
		}
	});

	it("reopens every applicable check and excludes only data recovery for an app without saved data", () => {
		for (const choice of ["yes", "no"] as const) {
			const review = confirmAll(choosePersistence(startReview(), choice));
			const total = choice === "yes" ? 9 : 7;
			expect(reviewProgress(review)).toEqual({
				total,
				verified: total,
				next: undefined,
			});
			for (const id of ids) {
				const excluded =
					choice === "no" && (id === "backup" || id === "restore");
				expect(reviewProgress(confirmCheck(review, id, false)).next).toBe(
					excluded ? undefined : id,
				);
			}
		}
	});

	it("drops old recovery evidence across changes and clears all answers on reset", () => {
		const complete = confirmAll(choosePersistence(startReview(), "yes"));
		for (const choice of ["no", "unsure"] as const) {
			const changed = choosePersistence(complete, choice);
			expect(reviewProgress(choosePersistence(changed, "yes"))).toEqual({
				next: "backup",
				total: 9,
				verified: 7,
			});
		}
		expect(reviewProgress(startReview()).verified).toBe(0);
	});
});
