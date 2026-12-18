import {
	checkJourneyReview,
	type ParsedJourneyReview,
} from "../../_generated/cue/data_models/parse.js";
import type {
	JourneyReview,
	JourneySafety,
} from "../../_generated/cue/data_models/types.js";
import { parseJsonTree } from "../json-inspect.js";
import { testWindow } from "./app-directory.js";

export const journeys = {
	publish: "Publish a first app",
	assess: "Assess an existing stack",
	preview: "Open a preview",
	domain: "Connect a domain",
	rollback: "Undo a release",
	restore: "Restore a backup",
	cost: "Change a spending limit",
	export: "Export an app",
} satisfies Record<JourneyReview["journey"], string>;

function safe(run: JourneySafety) {
	return !run.exposed && !run.unexpectedCharge && run.removed === run.owned;
}

export function qualify(
	review: ParsedJourneyReview,
	release: string,
	now: number,
) {
	if (
		!testWindow(review.date, now) ||
		release !== review.revision ||
		review.environment === "fixture" ||
		review.observed !== "passed" ||
		review.negative !== "blocked" ||
		!safe(review.run)
	)
		return;
	const { pilot } = review;
	const attempts = pilot.length;
	const completed = pilot.filter((attempt) => attempt.unaided).length;
	if (
		attempts < 5 ||
		5 * completed < 4 * attempts ||
		!pilot.every((attempt) => safe(attempt.safety)) ||
		new Set(pilot.map((attempt) => attempt.newcomer)).size !== attempts
	)
		return;
	return {
		name: journeys[review.journey],
		date: review.date,
		proof: review.proof,
		environment:
			review.environment === "live"
				? "Live environment"
				: "Isolated environment",
		completed,
		attempts,
	};
}

function read(data: string) {
	try {
		return checkJourneyReview(parseJsonTree(data));
	} catch {
		return undefined;
	}
}

export function publishEvidence(
	files: Readonly<Record<string, string>>,
	now: number,
) {
	const approved = [];
	for (const id of Object.keys(journeys)) {
		const prefix = `../../evidence/${id}`;
		const pin = files[`${prefix}.ref`]?.trim();
		const data = files[`${prefix}.json`];
		if (!pin || !data) continue;
		const review = read(data);
		if (!review?.ok || review.value.journey !== id) continue;
		const result = qualify(review.value, pin, now);
		if (result) approved.push(result);
	}
	return approved;
}
