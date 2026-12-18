import { isAbsolute, join } from "node:path";
import { SqliteCiStore } from "@hobo/ci-core/sqlite";
import {
	buildReviewedWorkflow,
	type ReviewedWorkflow,
	type ReviewedWorkflowQueue,
	reviewedWorkflowEvent,
} from "./reviewed-workflow.js";

type Build = Parameters<typeof buildReviewedWorkflow>;
type Review = (delivery: Readonly<ReviewedWorkflow>) => Promise<
	| {
			authority: Build[1];
			target: Build[2];
	  }
	| undefined
>;

export function createReviewedWorkflowQueue(
	directory: string,
	now: () => string = () => new Date().toISOString(),
) {
	if (!isAbsolute(directory))
		throw new Error(
			"Select an absolute private directory for reviewed workflows",
		);
	const store = new SqliteCiStore(join(directory, "reviewed-workflows.sqlite"));
	const enqueueReviewedWorkflow: ReviewedWorkflowQueue = async (input) => {
		const delivery = reviewedWorkflowEvent.parse(input);
		const { deliveryId, installationId, repositoryId } = delivery;
		await store.acceptWebhook({
			deliveryId,
			event: "workflow_run",
			installationId,
			repositoryId,
			rawBody: Buffer.from(JSON.stringify(delivery)),
			receivedAt: now(),
		});
	};
	async function processNext(github: Build[0], review: Review) {
		const claim = await store.claimWebhook(now(), 300_000);
		if (!claim) return { status: "idle" as const };
		const { deliveryId, token } = claim;
		try {
			const delivery = reviewedWorkflowEvent.parse(
				JSON.parse(Buffer.from(claim.rawBody).toString("utf8")),
			);
			if (
				claim.event !== "workflow_run" ||
				delivery.deliveryId !== deliveryId ||
				delivery.installationId !== claim.installationId ||
				delivery.repositoryId !== claim.repositoryId
			)
				throw new Error("Invalid reviewed workflow envelope");
			const binding = await review(Object.freeze(delivery));
			const result = binding
				? await buildReviewedWorkflow(
						github,
						binding.authority,
						binding.target,
						delivery,
					)
				: { status: "ignored" as const, reason: "unreviewed-workflow" };
			if (!(await store.ackWebhook(deliveryId, token)))
				return { status: "stale" as const, deliveryId };
			return { deliveryId, ...result };
		} catch {
			return {
				deliveryId,
				status: await store.failWebhook(deliveryId, token, now()),
			};
		}
	}
	return { enqueueReviewedWorkflow, processNext, close: () => store.close() };
}
