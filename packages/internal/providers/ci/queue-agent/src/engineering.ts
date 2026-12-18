import {
	assessReadiness,
	compareJobHistory,
	inspectWorkflow,
	type JobWindow,
	type ReadinessObservation,
	type ReviewEvidence,
	type ReviewRunner,
	type ReviewThreads,
	reReviewChanges,
	reviewChanges,
	type VerifiedFix,
} from "@hobo/ci-agent-core";
import { type ReviewCheckpoint, unresolvedLimit } from "./evidence-journal.js";
import {
	createImprovementPorts,
	type Improvement,
	type ImprovementHost,
	improvementProposal,
	verifyImprovementClosure,
} from "./improvement.js";
import {
	createPublicationPorts,
	digest,
	type Lease,
	type Proposal,
	type Publication,
	PublicationDigest,
	type PublicationHost,
	type PullTarget,
	readinessPublication,
	reviewPublications,
} from "./publication.js";
import type { RelayConnection } from "./relay.js";

export interface EngineeringEvidence {
	installationId: number;
	review: ReviewEvidence;
	state: string;
	fork: boolean;
	paths: readonly string[];
}

type EngineeringRole = "review" | "stewardship" | "analytics" | "issues";
export type EngineeringIntent = Publication | Improvement;
interface Grant {
	intervalMs: number;
	enabled(connection: RelayConnection): boolean;
}
interface Schedule extends Grant {
	reconcile?: boolean;
	run(
		evidence: EngineeringEvidence,
		signal: AbortSignal,
		checkpoint?: ReviewCheckpoint,
	): Promise<void>;
}
interface History {
	scope: Parameters<typeof improvementProposal>[0];
	baseline: JobWindow;
	current: JobWindow;
}
type Read<T> = (
	evidence: EngineeringEvidence,
	signal: AbortSignal,
) => Promise<T>;
type Analysis = {
	history: ReturnType<typeof compareJobHistory>;
	workflow: ReturnType<typeof inspectWorkflow>;
};
export interface EngineeringHost {
	target: Read<PullTarget | undefined>;
	propose(intent: EngineeringIntent, signal: AbortSignal): Promise<void>;
	review?: Grant & { runner: ReviewRunner } & (
			| { known?: Read<ReadonlySet<string>>; verifyFixes?: never }
			| {
					known?: never;
					verifyFixes: (
						evidence: EngineeringEvidence,
						previous: ReviewThreads,
						signal: AbortSignal,
					) => Promise<readonly (VerifiedFix & { installationId: number })[]>;
			  }
		);
	stewardship?: Grant & {
		retired?: Read<void>;
		observe: Read<Omit<ReadinessObservation, "diff">>;
	};
	analytics?: Grant & {
		observe: Read<History & { source: string }>;
		report: (result: Analysis, signal: AbortSignal) => Promise<void>;
	};
	issues?: Grant & {
		observe: Read<
			History & { resolution?: { prior: Improvement; implementedAt: number } }
		>;
		closure?: {
			host: ImprovementHost;
			recommend: (
				report: NonNullable<
					Awaited<ReturnType<typeof verifyImprovementClosure>>
				>,
				signal: AbortSignal,
			) => Promise<void>;
		};
	};
}

function bound(target: PullTarget | undefined, evidence: EngineeringEvidence) {
	const { review } = evidence;
	return (
		target &&
		target.installation === evidence.installationId &&
		target.repository === review.repository &&
		target.number === review.number &&
		target.revision === review.headSha &&
		target.baseSha === review.baseSha &&
		target.authorId !== target.botId
	);
}

function historyBound(scope: History["scope"], target: PullTarget) {
	return (
		scope.installation === target.installation &&
		scope.repository === target.repository &&
		scope.revision === target.revision &&
		scope.policy === target.policy &&
		scope.appId === target.appId &&
		scope.botId === target.botId &&
		scope.visibility === target.visibility
	);
}

export function createEngineeringSchedules(host: EngineeringHost) {
	const schedules: Partial<Record<EngineeringRole, Schedule>> = {};
	function register(
		role: EngineeringRole,
		grant: Grant,
		analyze: (
			input: EngineeringEvidence,
			target: PullTarget,
			signal: AbortSignal,
			checkpoint?: ReviewCheckpoint,
		) => Promise<readonly EngineeringIntent[]>,
	) {
		schedules[role] = {
			intervalMs: grant.intervalMs,
			enabled: (connection) => grant.enabled(connection),
			reconcile: role === "review" && Boolean(host.review?.verifyFixes),
			async run(evidence, signal, checkpoint) {
				signal.throwIfAborted();
				const { review, installationId } = evidence;
				const connection = { repository: review.repository, installationId };
				if (
					role === "stewardship" &&
					(evidence.state === "closed" || evidence.state === "merged") &&
					grant.enabled(connection)
				) {
					await host.stewardship?.retired?.(evidence, signal);
					return;
				}
				if (
					!review.complete ||
					evidence.fork ||
					evidence.state !== "open" ||
					!grant.enabled(connection)
				)
					return;
				const target = await host.target(evidence, signal);
				signal.throwIfAborted();
				if (!target || !bound(target, evidence) || !grant.enabled(connection))
					throw new Error("Engineering target changed");
				const intents = await analyze(evidence, target, signal, checkpoint);
				signal.throwIfAborted();
				const ensureCurrent = async () => {
					const current = await host.target(evidence, signal);
					signal.throwIfAborted();
					if (
						!current ||
						!bound(current, evidence) ||
						current.policy !== target.policy ||
						current.authorId !== target.authorId ||
						current.appId !== target.appId ||
						current.botId !== target.botId ||
						current.visibility !== target.visibility ||
						!grant.enabled(connection)
					)
						throw new Error("Engineering target changed");
				};
				for (const intent of intents) {
					await ensureCurrent();
					await host.propose(intent, signal);
					signal.throwIfAborted();
				}
				if (checkpoint) await ensureCurrent();
			},
		};
	}

	const { review, stewardship, analytics, issues } = host;
	if (review)
		register("review", review, async (evidence, target, signal, checkpoint) => {
			if (review.verifyFixes && !checkpoint)
				throw new Error("Missing review checkpoint");
			const prior = checkpoint?.previous;
			const fixes =
				review.verifyFixes && prior?.unresolved.length
					? await review.verifyFixes(
							structuredClone(evidence),
							structuredClone(prior),
							signal,
						)
					: [];
			if (fixes.some((fix) => fix.installationId !== target.installation))
				throw new Error("Wrong review installation");
			const known = await review.known?.(evidence, signal);
			signal.throwIfAborted();
			if (
				!review.enabled({
					repository: target.repository,
					installationId: target.installation,
				})
			)
				throw new Error("Engineering grant revoked");
			if (checkpoint && review.verifyFixes) {
				const result = await reReviewChanges(
					evidence.review,
					review.runner,
					signal,
					prior ?? {
						repository: target.repository,
						number: target.number,
						headSha: target.revision,
						baseSha: target.baseSha,
						unresolved: [],
					},
					fixes,
				);
				if (result.threads.unresolved.length > unresolvedLimit)
					throw new Error("Review thread limit exceeded");
				if (result.review.status === "reviewed")
					checkpoint.next = result.threads;
				return reviewPublications(target, result.review);
			}
			const result = await reviewChanges(
				evidence.review,
				review.runner,
				signal,
				known,
			);
			return reviewPublications(target, result);
		});
	if (stewardship)
		register("stewardship", stewardship, async (evidence, target, signal) => {
			const observation = await stewardship.observe(evidence, signal);
			if (
				observation.state !== evidence.state ||
				observation.entry.number !== target.number ||
				observation.queue.repository !== target.repository
			)
				return [];
			const assessment = assessReadiness({
				...observation,
				diff: {
					baseSha: target.baseSha,
					headSha: target.revision,
					paths: evidence.paths,
					complete: evidence.review.complete,
				},
			});
			const intent = readinessPublication(target, assessment);
			return intent ? [intent] : [];
		});
	if (analytics)
		register("analytics", analytics, async (evidence, target, signal) => {
			const { source, baseline, current, scope } = await analytics.observe(
				evidence,
				signal,
			);
			signal.throwIfAborted();
			if (
				!historyBound(scope, target) ||
				!analytics.enabled({
					repository: target.repository,
					installationId: target.installation,
				})
			)
				return [];
			await analytics.report(
				{
					workflow: inspectWorkflow(source),
					history: compareJobHistory(target.repository, baseline, current),
				},
				signal,
			);
			return [];
		});
	if (issues)
		register("issues", issues, async (evidence, target, signal) => {
			const { scope, baseline, current, resolution } = await issues.observe(
				evidence,
				signal,
			);
			signal.throwIfAborted();
			if (!historyBound(scope, target)) return [];
			if (resolution && issues.closure) {
				const report = await verifyImprovementClosure(
					issues.closure.host,
					resolution.prior,
					scope,
					baseline,
					current,
					resolution.implementedAt,
				);
				signal.throwIfAborted();
				if (report) {
					const latest = await host.target(evidence, signal);
					signal.throwIfAborted();
					if (
						latest &&
						bound(latest, evidence) &&
						latest.authorId === target.authorId &&
						historyBound(scope, latest) &&
						issues.enabled({
							installationId: latest.installation,
							repository: latest.repository,
						})
					)
						await issues.closure.recommend(report, signal);
				}
				return [];
			}
			const intent = improvementProposal(scope, baseline, current);
			return intent?.status === "proposed" ? [intent.issue] : [];
		});
	return schedules;
}

type Approval = Proposal & {
	role: { role: string; profile: string };
	task: { role: string };
	proposal: { taskDigest: string; evidenceDigest: string };
	decision: { proposalDigest: string; policy: string };
};

type Reservation = Lease & {
	state: string;
	policy: string;
	taskDigest: string;
	evidenceDigest: string;
};

export function engineeringOperationPorts(
	intent: EngineeringIntent,
	hosts: { publication?: PublicationHost; improvement?: ImprovementHost },
) {
	const ports =
		intent.action === "ci.issue"
			? hosts.improvement && createImprovementPorts(hosts.improvement, intent)
			: hosts.publication && createPublicationPorts(hosts.publication, intent);
	if (!ports) throw new Error("Missing publication host");
	const action =
		intent.action === "ci.review" ? "publish-review" : "publish-issue";
	function bind(
		input: Approval,
		lease: Reservation,
		state: "reserved" | "reconciling",
	) {
		if (
			input.role.role !== "ci-publisher" ||
			input.role.profile !== "operation" ||
			input.task.role !== input.role.role ||
			input.proposal.action !== action ||
			lease.state !== state ||
			![lease.taskDigest, lease.evidenceDigest, lease.proposalDigest].every(
				(value) => PublicationDigest.safeParse(value).success,
			) ||
			lease.operationDigest !==
				digest([
					String(intent.installation),
					intent.target,
					intent.revision,
					action,
					intent.intentDigest,
				]) ||
			lease.taskDigest !== input.proposal.taskDigest ||
			lease.evidenceDigest !== input.proposal.evidenceDigest ||
			lease.proposalDigest !== input.decision.proposalDigest ||
			lease.policy !== input.task.policy ||
			lease.policy !== input.decision.policy
		)
			throw new Error("Publication reservation mismatch");
		return { ...input, proposal: { ...input.proposal, action: intent.action } };
	}
	return {
		action,
		async dispatch(input: Approval, lease: Reservation) {
			return ports.dispatch(bind(input, lease, "reserved"), lease);
		},
		async lookup(input: Approval, lease: Reservation) {
			return ports.lookup(bind(input, lease, "reconciling"), lease);
		},
	};
}
