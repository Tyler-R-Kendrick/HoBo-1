import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePipeline } from "@hobo/ci-core/execution";
import { createWorkspaceBackend } from "@hobo/ci-core/workspace-backend";
import { expect, it } from "vitest";
import { createHostedRelayRuntime } from "../src/hosted-runtime.js";
import { createRelayHandler } from "../src/http-handler.js";
import { createReviewedWorkflowQueue } from "../src/reviewed-queue.js";
import {
	buildReviewedWorkflow,
	type ReviewedWorkflow,
} from "../src/reviewed-workflow.js";
import { signWebhookBody } from "../src/webhook-signature.js";
import { harness, NOW, run, SECRET, SHA } from "./fixtures.js";

it("binds successful workflow runs in the durable GitHub App inbox to a reviewed branch and exact changed paths", async () => {
	const h = harness();
	const workspace = mkdtempSync(join(tmpdir(), "reviewed-relay-"));
	let clock = NOW;
	const queueDirectory = mkdtempSync(join(tmpdir(), "reviewed-queue-"));
	let worker = createReviewedWorkflowQueue(queueDirectory, () => clock);
	try {
		const queue: ReviewedWorkflow[] = [];
		const repo = { id: 101, full_name: "org/repo" };
		const verifiedRun = {
			...run(),
			conclusion: "success",
			status: "completed",
			head_repository: repo,
		};
		const manualRun = { ...verifiedRun, id: 12, event: "workflow_dispatch" };
		const baseCommit = "b".repeat(40);
		let tip = SHA;
		let files = [{ filename: "unrelated.md" }];
		const github = {
			request: async (_installation: number, path: string) => {
				if (path === "/repos/org/repo/actions/runs/12")
					return Response.json(manualRun);
				if (path === "/repos/org/repo/actions/runs/11")
					return Response.json(verifiedRun);
				if (path === `/repos/org/repo/compare/${baseCommit}...${SHA}`)
					return Response.json({
						status: "ahead",
						merge_base_commit: { sha: baseCommit },
						files,
					});
				if (path === "/repos/org/repo/git/ref/heads/main")
					return Response.json({
						ref: "refs/heads/main",
						object: { type: "commit", sha: tip },
					});
				throw new Error("Unexpected API call");
			},
		};
		const runtime = createHostedRelayRuntime({
			store: h.ledger,
			github,
			identity: { verify: async () => h.identityClaims },
			webhookSecret: SECRET,
			now: () => NOW,
			control: async () => undefined,
			enqueueReviewedWorkflow: async (d) => {
				await worker.enqueueReviewedWorkflow(d);
				queue.push(d);
			},
		});
		const handle = createRelayHandler({
			application: runtime,
			webhookSecret: SECRET,
			now: () => NOW,
		});
		const accept = async (
			id: string,
			head: number,
			valid = true,
			manual = false,
		) => {
			const completed = manual ? manualRun : verifiedRun;
			const rawBody = Buffer.from(
				JSON.stringify({
					installation: { id: 10 },
					repository: repo,
					action: "completed",
					workflow_run: {
						...completed,
						head_repository: { ...repo, id: head },
					},
				}),
			);
			const signature = signWebhookBody(
				SECRET,
				valid ? rawBody : Buffer.from("other"),
			);
			const response = await handle(
				new Request("https://ci.example/ci/github/webhooks", {
					method: "POST",
					headers: {
						"x-hub-signature-256": signature,
						"x-github-delivery": id,
						"x-github-event": "workflow_run",
					},
					body: rawBody.toString("utf8"),
				}),
			);
			expect(response.status).toBe(valid ? 202 : 401);
			await runtime.drainInbox();
		};
		await accept("unsigned", 101, false);
		await accept("foreign", 900);
		expect(queue).toEqual([]);
		await accept("review", 101);
		const delivery = queue[0];
		if (!delivery) throw new Error("Missing signed workflow");
		expect(queue).toHaveLength(1);
		const digest = `sha256:${"d".repeat(64)}`;
		const revision = {
			commit: SHA,
			sourceDigest: digest,
			lockDigest: digest,
			settingsDigest: digest,
		};
		const target = {
			baseCommit,
			workflow: verifiedRun.path,
			accountId: "account-a",
			installationId: 10,
			repositoryId: 101,
			configurationRevision: 1,
			ref: "refs/heads/main",
			paths: ["src"],
			revision,
			environment: "staging",
			architecture: "arm64",
			location: "local" as const,
			toolchainDigest: digest,
			pipeline: parsePipeline(
				JSON.stringify({
					id: "release",
					accountId: "account-a",
					steps: [
						{
							id: "build",
							argv: [
								process.execPath,
								"-e",
								"require('node:fs').writeFileSync('out','hello')",
							],
							cwd: ".",
						},
					],
					artifactPaths: ["out"],
					timeoutSeconds: 30,
				}),
			),
		};
		const authority = {
			now: () => NOW,
			store: h.store,
			builders: [
				{
					offerId: "blacksmith-a",
					architecture: "arm64",
					toolchainDigest: digest,
					sourceDigest: digest,
					production: false,
					location: target.location,
					observedAt: NOW,
					validUntil: "2026-10-27T00:00:00Z",
					backend: createWorkspaceBackend({ workspace, kind: "gh-actions" }),
				},
			],
			resolve: async () => ({ ...revision, paths: [], complete: true }),
		};
		const execute = () =>
			buildReviewedWorkflow(github, authority, target, delivery);
		expect(await execute()).toMatchObject({ reason: "unrelated-path" });
		files = [{ filename: "src/index.ts" }];
		tip = baseCommit;
		expect(await execute()).toMatchObject({
			reason: "stale-or-incomplete-source",
		});
		tip = SHA;
		worker.close();
		worker = createReviewedWorkflowQueue(queueDirectory, () => clock);
		await worker.enqueueReviewedWorkflow(delivery);
		expect(
			await worker.processNext(github, async () => {
				throw new Error("No checkout");
			}),
		).toMatchObject({ status: "retry" });
		const bind = async () => ({ target, authority });
		expect(await worker.processNext(github, bind)).toEqual({ status: "idle" });
		clock = "2026-10-26T12:00:02Z";
		expect(await worker.processNext(github, bind)).toMatchObject({
			status: "verified",
			proof: { commit: SHA, requestedBy: 123, transferredArtifactBytes: 5 },
		});
		expect(await worker.processNext(github, bind)).toEqual({ status: "idle" });
		expect(await execute()).toMatchObject({ reason: "duplicate-delivery" });
		const initial = h.store.configuration();
		const connection = initial?.configuration.connections[0];
		if (!connection || !initial) throw new Error("Missing connection");
		connection.allowedEvents.push("workflow_dispatch");
		const updated = h.store.configure(
			initial.configuration,
			initial.revision,
			NOW,
		);
		const manual = (deliveryId: string) =>
			buildReviewedWorkflow(
				github,
				authority,
				{ ...target, configurationRevision: updated.revision },
				{ ...delivery, trigger: "workflow_dispatch", runId: 12, deliveryId },
			);
		await accept("manual", 101, true, true);
		expect(
			await worker.processNext(github, async () => ({
				authority,
				target: { ...target, configurationRevision: updated.revision },
			})),
		).toMatchObject({
			status: "verified",
			proof: { runId: 12, runAttempt: 1, requestedBy: 123 },
		});
		expect(await manual("manual-redelivery")).toMatchObject({
			reason: "duplicate-delivery",
		});
	} finally {
		worker.close();
		rmSync(queueDirectory, { recursive: true, force: true });
		h.store.close();
		h.ledger.close();
		rmSync(workspace, { recursive: true, force: true });
	}
}, 30000);
