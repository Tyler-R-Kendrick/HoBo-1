import { toJsonString } from "@bufbuild/protobuf";
import { ReleaseRecordSchema } from "../../_generated/cd_pb.js";
import { parseDigest } from "../../artifacts/digest.js";
import type { CdContext } from "../../ports.js";
import { planIdentity } from "../../promotion/release-plan.js";
import type { ReleaseCohort } from "../release-enable.js";
import type { ReleaseUpgradeInput } from "../release-upgrade.js";
import type { DeliveryHost, ReviewedDeliveryPorts } from "./contracts.js";
import { createReleaseCutover } from "./cutover.js";
import { hostedWeb } from "./hosted-recovery.js";
import { digest, unavailable } from "./journal.js";
import { type Current, type Review, select } from "./review.js";

function forTarget(r: Review, cohort: ReleaseCohort) {
	return (
		r.nodes.find(
			(n) =>
				n.step.targetId === cohort.targetId &&
				n.step.operation === cohort.capability,
		) ?? unavailable()
	);
}

export function cutover(
	runtime: DeliveryHost,
	current: Current,
	inputs: ReviewedDeliveryPorts["read"],
	verifyNormalized: ReviewedDeliveryPorts["verifyNormalized"],
) {
	const tenant = runtime.ctx.tenant;
	async function live(cohort: ReleaseCohort, ctx: CdContext, review?: Review) {
		const { input, step } = forTarget(review ?? (await current(ctx)), cohort);
		const g = input.gate;
		if (
			!g ||
			cohort.tenant !== tenant ||
			cohort.app !== input.target.app ||
			cohort.targetId !== step.targetId ||
			cohort.capability !== step.operation ||
			g.expiresAt <= ctx.now() ||
			g.approvedAt > ctx.now()
		)
			return unavailable();
		return g;
	}
	const proofs: Pick<ReleaseUpgradeInput, "resolve" | "verifyNormalized"> = {
		async resolve(record) {
			const rows = await inputs();
			const first = rows?.[0];
			if (!rows || !first) return;
			const view = await runtime.cd.releases.get(first.releaseId, runtime.ctx);
			if (
				!view?.bindings.some((b) => b.freightId === record.freightId) &&
				(rows.some((n) => n.target.provider === "yard") ||
					(await current(runtime.ctx)).nodes.some((n) =>
						hostedWeb(n.input, n.provider),
					))
			) {
				const entries = (
					await runtime.cd.releases.list(first.target.app, runtime.ctx)
				).filter(
					(e) =>
						e.release &&
						!e.withdrawal &&
						e.bindings.some((b) => b.freightId === record.freightId),
				);
				const [prior] = entries;
				const links = prior?.bindings.filter(
					(b) => b.freightId === record.freightId,
				);
				const proof = links?.[0]?.evidenceRefs.find((v) => parseDigest(v));
				if (
					!prior?.release ||
					entries.length !== 1 ||
					links?.length !== 1 ||
					!links[0] ||
					!proof ||
					!(await runtime.cd.releases.isEligible(prior.releaseId, runtime.ctx))
				)
					return;
				return {
					release: toJsonString(ReleaseRecordSchema, prior.release),
					memberKey: links[0].key,
					evidenceDigest: digest(proof),
				};
			}
			const matches = view?.bindings.filter(
				(b) => b.freightId === record.freightId,
			);
			if (!view?.release || matches?.length !== 1) return;
			const link = matches[0];
			const node = rows.find(
				(n) =>
					n.memberKey === link?.key &&
					link.evidenceRefs.includes(n.sourceEvidence),
			);
			if (!link || !node) return;
			return {
				release: toJsonString(ReleaseRecordSchema, view.release),
				memberKey: link.key,
				evidenceDigest: digest(node.sourceEvidence),
			};
		},
		verifyNormalized,
	};
	return createReleaseCutover(tenant, runtime.store, {
		...proofs,
		async administrator(change, ctx) {
			return (
				ctx.principal.kind === "user" &&
				!ctx.principal.delegatedBy &&
				(await live(change.cohort, ctx)).administrator === ctx.principal.id
			);
		},
		async changeAuthority(change, ctx) {
			const g = await live(change.cohort, ctx);
			const c = g.change;
			if (
				!c ||
				g.administrator !== ctx.principal.id ||
				g.version !== change.expectedVersion ||
				change.mode !== c.mode ||
				change.approval !== c.approval ||
				change.comparison !== c.comparison
			)
				return;
			return {
				...c,
				approver: digest(c.approver),
				proposer: digest(c.proposer),
			};
		},
		async snapshot(cohort, ctx, legacy) {
			const r = await current(ctx);
			const g = await live(cohort, ctx, r);
			const { camps } = legacy;
			let priorCamps = camps;
			for (const { yard, applied } of r.nodes) {
				if (!yard || !applied) continue;
				const head = priorCamps.find((c) => c.campId === yard.campId);
				if (
					!head ||
					head.setId !== applied.setId ||
					head.freightId !== yard.freightId
				)
					return unavailable();
				const { base } = yard;
				priorCamps = base
					? priorCamps.map((c) =>
							c === head
								? {
										campId: base.campId,
										setId: base.setId,
										freightId: base.freightId,
									}
								: c,
						)
					: priorCamps.filter((c) => c !== head);
			}
			if (planIdentity({ ...legacy, camps: priorCamps }) !== g.legacyDigest)
				return unavailable();
			return {
				tenant,
				targetId: cohort.targetId,
				legacy,
				priorCamps,
				generation: g.generation,
				revision: planIdentity(g.expectedRevision),
				observed: planIdentity(g.observedRevision),
				approvals: digest(g.approvals),
				retention: digest(g.retention),
				recovery: digest(g.recovery),
				credentialsReady: g.credentialsReady,
				allowed: g.allowed,
				writers: g.writers,
				drained: g.writers.every((w) => w.drained),
			};
		},
		async worker(command, ctx) {
			const r = select(await current(ctx), command.subject.stepId);
			const { gate } = r.input;
			if (
				!gate ||
				command.subject.planDigest !== r.plan.planDigest ||
				command.subject.generation !== r.plan.generation ||
				command.subject.targetId !== r.step.targetId ||
				command.subject.operation !== r.step.operation
			)
				return;
			return gate;
		},
	});
}
