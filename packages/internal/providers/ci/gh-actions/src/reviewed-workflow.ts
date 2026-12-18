import {
	type BuildAuthority,
	buildReviewedDelivery,
	type ReviewedBranch,
} from "@hobo/ci-core/reviewed-build";
import { z } from "zod";
import { type GithubTransport, getRun } from "./github.js";

const sha = z.string().regex(/^[a-f0-9]{40}$/u);
const id = z.number().int().positive();
const repository = z.object({
	id,
	full_name: z.string().regex(/^[a-zA-Z0-9_-]+\/[a-zA-Z0-9_.-]+$/u),
});
const runEvent = z.object({
	action: z.literal("completed"),
	installation: z.object({ id }),
	repository,
	workflow_run: z.object({
		id,
		event: z.enum(["push", "workflow_dispatch"]),
		run_attempt: z.literal(1),
		head_sha: sha,
		head_branch: z.string().min(1).max(255),
		head_repository: repository,
		conclusion: z.literal("success"),
		actor: z.object({ id }),
		path: z.string().regex(/^\.github\/workflows\/[a-zA-Z0-9._-]+\.ya?ml$/u),
	}),
});
const comparison = z.object({
	status: z.literal("ahead"),
	merge_base_commit: z.object({ sha }),
	files: z
		.array(
			z.object({
				filename: z.string(),
				previous_filename: z.string().optional(),
			}),
		)
		.max(299),
});
const head = z.object({
	ref: z.string(),
	object: z.object({ type: z.literal("commit"), sha }),
});
export const reviewedWorkflowEvent = z
	.object({
		deliveryId: z.string().regex(/^[A-Za-z0-9-]{1,128}$/u),
		runId: id,
		actorId: id,
		installationId: id,
		repositoryId: id,
		trigger: z.enum(["push", "workflow_dispatch"]),
		commit: sha,
		ref: z.string().startsWith("refs/heads/"),
		workflow: z.string(),
		repository: z.string(),
	})
	.strict();
export type ReviewedWorkflow = z.infer<typeof reviewedWorkflowEvent>;
export type ReviewedWorkflowQueue = (
	delivery: ReviewedWorkflow,
) => Promise<void>;

export function readReviewedWorkflow(rawBody: Buffer, deliveryId: string) {
	const checked = runEvent.safeParse(JSON.parse(rawBody.toString("utf8")));
	if (!checked.success) return;
	const { workflow_run: run, installation, repository: repo } = checked.data;
	if (
		repo.id !== run.head_repository.id ||
		repo.full_name !== run.head_repository.full_name
	)
		return;
	return reviewedWorkflowEvent.parse({
		deliveryId,
		installationId: installation.id,
		repositoryId: repo.id,
		repository: repo.full_name,
		runId: run.id,
		actorId: run.actor.id,
		trigger: run.event,
		ref: `refs/heads/${run.head_branch}`,
		commit: run.head_sha,
		workflow: run.path,
	});
}

export async function buildReviewedWorkflow(
	github: GithubTransport,
	authority: BuildAuthority,
	review: ReviewedBranch & { workflow: string; baseCommit: string },
	input: ReviewedWorkflow,
) {
	const queued = reviewedWorkflowEvent.parse(input);
	const { workflow, baseCommit } = review;
	if (queued.workflow !== workflow || !sha.safeParse(baseCommit).success)
		return { status: "ignored" as const, reason: "unreviewed-workflow" };
	const delivery = {
		...queued,
		id: queued.deliveryId,
		runAttempt: 1,
		fork: false,
	};
	return buildReviewedDelivery(
		{
			...authority,
			resolve: async (connection, ref, commit) => {
				const incomplete = { ...review.revision, paths: [], complete: false };
				if (
					connection.repository.toLowerCase() !==
					queued.repository.toLowerCase()
				)
					return incomplete;
				const { installationId, repository: repo } = connection;
				const run = await getRun(github, installationId, repo, queued.runId);
				if (
					run.id !== queued.runId ||
					run.run_attempt !== 1 ||
					run.path !== workflow ||
					run.actor.id !== queued.actorId ||
					run.conclusion !== "success" ||
					run.status !== "completed" ||
					run.repository.id !== connection.repositoryId ||
					run.head_repository?.id !== connection.repositoryId ||
					run.head_sha !== commit ||
					`refs/heads/${run.head_branch}` !== ref ||
					run.event !== queued.trigger
				)
					return incomplete;
				const paths: string[] = [];
				if (run.event === "push") {
					const response = await github.request(
						installationId,
						`/repos/${repo}/compare/${baseCommit}...${commit}`,
					);
					if (!response.ok) return incomplete;
					const diff = comparison.safeParse(await response.json());
					if (!diff.success || diff.data.merge_base_commit.sha !== baseCommit)
						return incomplete;
					for (const file of diff.data.files) {
						paths.push(file.filename);
						if (file.previous_filename) paths.push(file.previous_filename);
					}
				}
				const measured = await authority.resolve(connection, ref, commit);
				const branch = ref.slice("refs/heads/".length).split("/");
				if (branch.some((part) => !part || part === ".." || part === "."))
					return incomplete;
				const response = await github.request(
					installationId,
					`/repos/${repo}/git/ref/heads/${branch.map(encodeURIComponent).join("/")}`,
				);
				if (!response.ok) return incomplete;
				const tip = head.safeParse(await response.json());
				if (
					!tip.success ||
					tip.data.ref !== ref ||
					tip.data.object.sha !== commit
				)
					return incomplete;
				return { ...measured, paths };
			},
		},
		review,
		delivery,
	);
}
