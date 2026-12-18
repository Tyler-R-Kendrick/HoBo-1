import { isDeepStrictEqual } from "node:util";
import { parseDigest } from "@hobo/cd-core/artifacts";
import {
	parseReleaseActionResponse,
	type ReleaseActionResponse,
} from "@hobo/cd-core/service";
import { z } from "zod";
import { runCdReleaseCommand } from "../../src/cd-release-cli.js";
import type { CdReleaseClient } from "../../src/cd-release-session.js";
import { parseJsonObject } from "../../src/json.js";

type Role = "proposer" | "approver" | "executor" | "responder";
export type YardReview = Readonly<{
	releaseId: string;
	targetId: string;
	planDigest: string;
	recovery: boolean;
}>;

function unavailable(): never {
	throw new Error("Reviewed operator trial refused");
}

export function reviewedYardClient(
	app: string,
	getClient: (role: Role) => CdReleaseClient,
) {
	async function send(
		role: Role,
		verb: string,
		subject: string,
		params: readonly string[],
		write?: { version: number; key: string },
	) {
		const args = [
			verb,
			"--app",
			app,
			"--subject",
			subject,
			...params,
			"--json",
		];
		if (write)
			args.push(
				"--expected-version",
				String(write.version),
				"--idempotency-key",
				write.key,
				"--reason",
				"Isolated mixed Yard qualification",
				"--reviewed",
			);
		const result = await runCdReleaseCommand(args, getClient(role));
		const receipt = parseReleaseActionResponse(parseJsonObject(result.stdout));
		if (!receipt) return unavailable();
		return receipt;
	}
	function accepted(
		receipt: ReleaseActionResponse,
		subject: string,
		evidence: string,
	) {
		if (
			receipt.app !== app ||
			receipt.subjectId !== subject ||
			receipt.decision !== "accepted" ||
			!receipt.operationId ||
			receipt.evidenceRefs[0] !== evidence
		)
			throw new Error(`Reviewed operator trial refused (${receipt.reason})`);
		return { ...receipt, operationId: receipt.operationId };
	}
	return {
		async adopt(source: string, candidateId: string, releaseId: string) {
			const seen = await send("proposer", "inspect-source", source, [
				"--subscription",
				source,
			]);
			if (
				seen.app !== app ||
				seen.subjectId !== source ||
				seen.decision !== "inspected" ||
				seen.evidenceRefs[0] !== candidateId ||
				seen.evidenceRefs[1] !== releaseId
			)
				return unavailable();
			const adopted = await send(
				"proposer",
				"adopt",
				source,
				["--candidate-id", candidateId],
				{ version: 1, key: `adopt-${releaseId.slice(7)}` },
			);
			return accepted(adopted, source, releaseId).operationId;
		},
		async review(plan: YardReview, confirm: () => Promise<boolean>) {
			const { releaseId, targetId, planDigest, recovery } = plan;
			const key = planDigest.slice(7);
			const proposal = accepted(
				await send(
					"proposer",
					"propose",
					releaseId,
					["--target-id", targetId],
					{
						version: 0,
						key: `propose-${key}`,
					},
				),
				releaseId,
				planDigest,
			);
			const proposed = await runCdReleaseCommand(
				["plans", "show", planDigest, "--json"],
				getClient("approver"),
			);
			z.object({
				ok: z.literal(true),
				value: z.object({
					app: z.literal(app),
					releaseId: z.literal(releaseId),
					planId: z.literal(planDigest),
					pendingApprovals: z.literal(1),
					withdrawn: z.literal(false),
					desired: z.tuple([
						z.object({
							targetId: z.literal(targetId),
							provider: z.literal("yard"),
							operation: z.literal(recovery ? "restore" : "deploy"),
						}),
					]),
				}),
			}).parse(parseJsonObject(proposed.stdout));
			if (proposal.evidenceRefs[1] !== targetId || (await confirm()) !== true)
				return unavailable();
			const params = ["--plan-digest", planDigest];
			const approval = accepted(
				await send("approver", "approve", releaseId, params, {
					version: 1,
					key: `approve-${key}`,
				}),
				releaseId,
				planDigest,
			);
			if (approval.evidenceRefs[1] !== targetId) return unavailable();
			const verb = recovery ? "recover" : "execute";
			const wrong = await send("proposer", verb, releaseId, params, {
				version: 2,
				key: `refuse-${key}`,
			});
			if (wrong.reason !== "DENIED") return unavailable();
			let receipt: ReleaseActionResponse | undefined;
			let sequence = 0;
			async function submit() {
				return accepted(
					await send(
						recovery ? "responder" : "executor",
						verb,
						releaseId,
						params,
						{
							version: 2,
							key: [verb, key, sequence].join("-"),
						},
					),
					releaseId,
					planDigest,
				);
			}
			return {
				proposal: proposal.operationId,
				approval: approval.operationId,
				async advance() {
					const prior = receipt;
					sequence++;
					const next = await submit();
					if (
						!parseDigest(next.evidenceRefs[1] ?? "") ||
						(prior && next.evidenceRefs[1] !== prior.evidenceRefs[1])
					)
						return unavailable();
					receipt = next;
					return next;
				},
				async ready(campId: string, memberKey: string, freightId: string) {
					const id = receipt?.evidenceRefs[1];
					if (!id) return unavailable();
					const read = await runCdReleaseCommand(
						["operations", "show", id, "--json"],
						getClient(recovery ? "responder" : "executor"),
					);
					const step = z.object({
						campId: z.literal(campId),
						targetId: z.literal(targetId),
						memberKey: z.literal(memberKey),
						operationId: z.literal(id),
						rolloutStatus: z.enum(["READY", "PENDING"]),
					});
					const view = z
						.object({
							ok: z.literal(true),
							value: z.object({
								app: z.literal(app),
								releaseId: z.literal(releaseId),
								planId: z.literal(planDigest),
								operationId: z.literal(id),
								withdrawn: z.literal(false),
								state: z.enum(["running", "accepted"]),
								evidenceDigest: z
									.string()
									.refine((value) => !!parseDigest(value))
									.optional(),
								desired: z.tuple([step]),
								bindings: z.array(
									z.object({ key: z.string(), freightId: z.string() }),
								),
							}),
						})
						.parse(parseJsonObject(read.stdout)).value;
					if (
						!view.bindings.some(
							(b) => b.key === memberKey && b.freightId === freightId,
						)
					)
						return unavailable();
					if (
						view.state === "running" &&
						view.desired[0].rolloutStatus === "PENDING"
					)
						return false;
					if (view.state !== "accepted" || !view.evidenceDigest)
						return unavailable();
					return view.desired[0].rolloutStatus === "READY";
				},
				async replay() {
					if (!receipt || !isDeepStrictEqual(receipt, await submit()))
						return unavailable();
				},
			};
		},
	};
}
