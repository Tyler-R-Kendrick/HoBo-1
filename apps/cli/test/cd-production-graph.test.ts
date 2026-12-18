import { beforeEach, it } from "vitest";
import {
	type PreparedReview,
	prepareReview,
} from "./support/cd-controller-review.js";

let reviewed: PreparedReview;
let first: Awaited<ReturnType<PreparedReview["dispatchFirst"]>>;

beforeEach(async (context) => {
	reviewed = await prepareReview(true, context);
}, 30_000);
beforeEach(async () => {
	await reviewed.enableFirst();
	first = await reviewed.dispatchFirst();
	await reviewed.replayFirst(first);
}, 30_000);

it("executes an approved graph only after each dependency soaks and each target passes its writer gate", async () => {
	await reviewed.advance(first);
	await reviewed.assertStale();
}, 30_000);
