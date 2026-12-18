import type { JsonObject, PositionedEvent, PrincipalRef } from "@hobo/core";
import {
	ReleaseRecordedRecordSchema,
	ReleaseRecordSchema,
} from "../_generated/cd_pb.js";
import {
	checkReleaseRecordedRecord,
	checkReleaseWithdrawnRecord,
} from "../_generated/cue/release/parse.js";
import { parseDigest, sha256Digest } from "../artifacts/digest.js";
import { principalKey } from "../authz/authorizer.js";
import { CD_EVENTS, CD_STREAMS } from "../events.js";
import { decode } from "../freight/journal.js";
import {
	isJsonNumber,
	isJsonObject,
	isJsonString,
	objectAt,
	stringAt,
} from "../freight/json.js";
import { parseRelease, releaseId } from "../freight/release.js";
import type { Digest } from "../ports.js";
import { planIdentity } from "../promotion/release-plan.js";
import {
	type OperationStatus,
	releaseOperationId,
} from "../reconcile/release-operations.js";
import { acceptedReceipt, followStream } from "./release-continuation.js";
import { safeText } from "./release-label.js";
import { releaseTrailProjection } from "./release-trails.js";
import type { ReleaseReader } from "./release-views.js";
import type { ReleaseReadRoute } from "./routes.js";
import { recordJson } from "./wire.js";

function count<T>(v: T) {
	return isJsonNumber(v) && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
}
function digest<T>(v: T) {
	return isJsonString(v) ? parseDigest(v) : undefined;
}
const hash = (fields: readonly string[]) =>
	sha256Digest(new TextEncoder().encode(JSON.stringify(fields)));
type TimelineEntry = Readonly<{
	position: string;
	at: string;
	type: string;
	releaseId: string;
	planId?: Digest;
	operationId?: Digest;
}>;
type ReleaseEntry = {
	app: string;
	version: string;
	releaseId: string;
	recordedAt: string;
	withdrawn: boolean;
	identity: ReturnType<typeof recordJson>;
	revisions: ReadonlyMap<string, string>;
	bindings: readonly Readonly<{
		key: string;
		freightId: string;
		evidenceRefs: readonly string[];
	}>[];
	timeline: TimelineEntry[];
};
function assignment(input: JsonObject, release: ReleaseEntry) {
	const target = objectAt(input, "target");
	const stepId = safeText(input.stepId);
	const targetId = digest(input.targetId);
	const memberKey = safeText(input.memberKey);
	if (!stepId || !targetId || !target || !memberKey) return;
	const revision = release.revisions.get(memberKey);
	if (!revision || target.app !== release.app) return;
	const exposure = objectAt(input, "exposure");
	if (!Array.isArray(input.dependencyIds) || input.dependencyIds.length > 1024)
		return;
	const dependencyIds = input.dependencyIds.flatMap((id) => safeText(id) ?? []);
	if (dependencyIds.length !== input.dependencyIds.length) return;
	return {
		stepId,
		targetId,
		memberKey,
		revision,
		operation: safeText(input.operation),
		assurance: safeText(input.assurance),
		provider: safeText(target.provider),
		campId: safeText(target.campId),
		environment: safeText(target.environment),
		project: safeText(target.project),
		resourceId: safeText(target.resourceId),
		account: safeText(target.account),
		predecessorId: safeText(input.predecessorId),
		dependencyIds,
		stateVersion: safeText(input.stateVersion),
		recovery: safeText(input.recovery),
		unit: safeText(exposure?.unit),
		percent: count(exposure?.percent),
		evidenceRefs: Array.isArray(input.evidenceDigests)
			? input.evidenceDigests.flatMap((v) => digest(v) ?? [])
			: [],
	};
}
function reviewActors(principal: PrincipalRef) {
	const ids = new Set<string>();
	for (
		let actor: PrincipalRef | undefined = principal;
		actor;
		actor = actor.delegatedBy
	) {
		const key = principalKey(actor);
		if (
			!isJsonString(actor.id) ||
			!actor.id.trim() ||
			ids.size >= 16 ||
			ids.has(key)
		)
			return;
		ids.add(key);
	}
	return ids.size ? ids : undefined;
}
function reviewAction(type: string) {
	switch (type) {
		case "release.PlanProposed":
			return "propose";
		case "release.PlanApproved":
			return "approve";
		case "release.PlanRejected":
			return "reject";
		default:
			return;
	}
}
export const RELEASE_ROLLOUT_STATUSES = [
	"READY",
	"PENDING",
	"HEALTH_BREACH",
	"DEPENDENCY",
	"POLICY",
	"UNKNOWN_OUTCOME",
	"PAUSED",
	"REVOKED",
] as const;
type RolloutStatus = (typeof RELEASE_ROLLOUT_STATUSES)[number];
type StepView = {
	configDigest: Digest;
	operationId: Digest;
	startedAt: number;
	status?: RolloutStatus;
};
type PlanEntry = {
	submission?: {
		requestDigest: Digest;
		operationId: Digest;
		at: string;
		version: number;
		stopped?: string;
	};
	steps: Map<string, StepView>;
	rolloutVersion: number;
	paused: boolean;
	review: "proposed" | "approved" | "rejected" | "accepted";
	releaseId: string;
	planId: Digest;
	generation: number;
	expiresAt: number;
	desired: NonNullable<ReturnType<typeof assignment>>[];
};
export type ReleaseDestination = PlanEntry["desired"][number];
type OperationEntry = {
	releaseId: string;
	planId: Digest;
	operationId: Digest;
	targetId: Digest;
	stepId: string;
	action: string;
	state: OperationStatus;
	seq: number;
	evidenceDigest: Digest | undefined;
	at: string;
	requestDigest: Digest;
	fence: bigint;
};
type ProjectedOperation = Omit<OperationEntry, "fence"> & {
	submitted?: boolean;
	failure?: string;
};
function opState(type: string): OperationStatus | undefined {
	switch (type) {
		case "release.OperationIntent":
			return "running";
		case "release.OperationUncertain":
			return "uncertain";
		case "release.OperationAccepted":
			return "accepted";
		case "release.OperationCancelled":
			return "cancelled";
		default:
			return;
	}
}
export function releaseProjection(
	reader: ReleaseReader,
	scope: ReleaseReadRoute | "stream",
) {
	const trails =
		scope !== "stream" && scope.kind === "releases"
			? undefined
			: releaseTrailProjection(reader.ctx.tenant, scope);
	const releases = new Map<string, ReleaseEntry>();
	const plans = new Map<string, PlanEntry>();
	const operations = new Map<string, OperationEntry>();
	const proposers = new Map<string, ReadonlySet<string>>();
	const scheduled = new Map<string, JsonObject>();
	const admitted = new Map<string, PlanEntry>();
	function operation(id: string): ProjectedOperation | undefined {
		const actual = operations.get(id);
		const plan = admitted.get(id);
		if (!plan?.submission) return actual;
		const { submission } = plan;
		const target = plan.desired.find(
			(t) => plan.steps.get(t.stepId)?.operationId === id,
		);
		const step = target && plan.steps.get(target.stepId);
		if (
			!target?.operation ||
			!step ||
			(actual && actual.requestDigest !== step.configDigest)
		)
			return;
		const done = step.status === "READY" || step.status === "HEALTH_BREACH";
		const failure =
			done || !submission.stopped
				? undefined
				: submission.stopped === "settled"
					? "INSUFFICIENT_EVIDENCE"
					: submission.stopped;
		const uncertain = failure === "UNKNOWN_OUTCOME";
		const entry = actual ?? {
			releaseId: plan.releaseId,
			planId: plan.planId,
			stepId: target.stepId,
			targetId: target.targetId,
			operationId: step.operationId,
			action: target.operation,
			state: "running" as const,
			at: submission.at,
			requestDigest: step.configDigest,
			evidenceDigest: undefined,
			seq: 0,
		};
		return {
			...entry,
			submitted: true,
			seq: entry.seq + submission.version + (failure ? 1 : 0),
			...(failure
				? {
						failure,
						at: submission.at,
						state:
							uncertain || entry.state === "uncertain"
								? ("uncertain" as const)
								: entry.state === "running"
									? ("cancelled" as const)
									: entry.state,
					}
				: undefined),
		};
	}
	function destinations(plan: PlanEntry, subject?: ProjectedOperation) {
		return plan.desired.map((target) => {
			const match = plan.steps.get(target.stepId);
			const step =
				subject && subject.operationId !== match?.operationId
					? undefined
					: match;
			const current = step && operation(step.operationId);
			const operationId =
				step && current?.requestDigest === step.configDigest
					? step.operationId
					: undefined;
			const terminal =
				step?.status === "READY" || step?.status === "HEALTH_BREACH";
			const rolloutStatus =
				step && plan.paused && !terminal
					? "PAUSED"
					: current?.failure
						? current.state === "uncertain"
							? "UNKNOWN_OUTCOME"
							: current.failure === "REVOKED"
								? "REVOKED"
								: "POLICY"
						: (step?.status ?? (current?.submitted ? "PENDING" : undefined));
			return { ...target, operationId, rolloutStatus };
		});
	}
	const apps = new Set(reader.apps);
	const tenant = reader.ctx.tenant;
	function apply({
		event,
		position,
	}: PositionedEvent): TimelineEntry | undefined {
		const { type, streamId, data, seq } = event;
		if (event.tenant !== tenant || event.v !== 1 || !isJsonObject(data)) return;
		if (!type.startsWith("release.")) {
			const item = trails?.observe(event, data, position);
			if (item)
				return {
					type,
					position: item.position,
					at: item.at,
					releaseId: item.releaseId,
				};
			return;
		}
		const common = { type, position: String(position), at: event.ts };
		if (
			type === CD_EVENTS.ReleaseRecorded ||
			type === CD_EVENTS.ReleaseEvidenceAttached
		) {
			if (!checkReleaseRecordedRecord(data).ok) return;
			const record = decode(ReleaseRecordedRecordSchema, data);
			if (!record?.release || !apps.has(record.release.app)) return;
			const result = parseRelease(record.release);
			if (!result.ok || releaseId(result.value) !== record.releaseId) return;
			const { app, version, members } = result.value;
			const expected = CD_STREAMS.release(hash([tenant, app, version]));
			const previous = releases.get(record.releaseId);
			if (
				streamId !== expected ||
				(type === CD_EVENTS.ReleaseRecorded) !== !previous ||
				previous?.withdrawn ||
				record.bindings.length !== members.length ||
				record.bindings.some(
					(binding, i) =>
						binding.key !== members[i]?.key ||
						binding.evidenceRefs.some((ref) => !parseDigest(ref)) ||
						(members[i]?.subject.case === "content"
							? !parseDigest(binding.freightId)
							: binding.freightId !== ""),
				)
			)
				return;
			const item = { ...common, releaseId: record.releaseId };
			const timeline = previous?.timeline ?? [];
			timeline.push(item);
			releases.set(record.releaseId, {
				app,
				version,
				releaseId: record.releaseId,
				recordedAt: previous?.recordedAt ?? record.recordedAt,
				withdrawn: false,
				identity: recordJson(ReleaseRecordSchema, result.value),
				revisions: new Map(
					members.map((member) => [
						member.key,
						member.subject.case === "content"
							? member.subject.value
							: (member.subject.value?.id ?? ""),
					]),
				),
				bindings: record.bindings.map(({ key, freightId, evidenceRefs }) => ({
					key,
					freightId,
					evidenceRefs,
				})),
				timeline,
			});
			return item;
		}
		if (type === CD_EVENTS.ReleaseWithdrawn) {
			const id = digest(data.releaseId);
			const release = id ? releases.get(id) : undefined;
			if (
				!id ||
				!release ||
				!checkReleaseWithdrawnRecord(data).ok ||
				streamId !==
					CD_STREAMS.release(hash([tenant, release.app, release.version]))
			)
				return;
			release.withdrawn = true;
			const item = { ...common, releaseId: id };
			release.timeline.push(item);
			return item;
		}
		if (type === "release.CommandDecided") {
			const pending = scheduled.get(streamId);
			if (!pending) return;
			scheduled.delete(streamId);
			const id = digest(pending.planDigest);
			const plan = id && plans.get(id);
			const app = plan && releases.get(plan.releaseId)?.app;
			const receipt = app && acceptedReceipt(event, pending, app);
			const requestDigest = digest(pending.requestDigest);
			const operationId = digest(pending.operationId);
			if (
				!plan ||
				(plan.submission && plan.submission.stopped !== "REVOKED") ||
				!receipt ||
				receipt.subjectId !== plan.releaseId ||
				!requestDigest ||
				!operationId
			)
				return;
			const ids = new Set(receipt.evidenceRefs.slice(1, -1));
			if (
				ids.size !== plan.steps.size ||
				ids.size + 2 !== receipt.evidenceRefs.length ||
				![...plan.steps.values()].every((step) => ids.has(step.operationId))
			)
				return;
			plan.submission = {
				requestDigest,
				operationId,
				at: event.ts,
				version: plan.submission ? plan.submission.version + 2 : 1,
			};
			for (const key of ids) admitted.set(key, plan);
			return;
		}
		const planId = digest(data.planDigest);
		if (!planId) return;
		if (
			type === "release.ObservationScheduled" ||
			type === "release.ObservationStopped"
		) {
			const plan = plans.get(planId);
			const release = plan && releases.get(plan.releaseId);
			if (
				plan?.review !== "accepted" ||
				!release ||
				streamId !== followStream(tenant, release.app) ||
				data.generation !== plan.generation
			)
				return;
			if (type === "release.ObservationScheduled") {
				if (
					(!plan.submission || plan.submission.stopped === "REVOKED") &&
					digest(data.requestRef) &&
					digest(data.admission)
				)
					scheduled.set(`cd-release-command-${data.requestRef}`, data);
			} else if (
				plan.submission &&
				!plan.submission.stopped &&
				plan.submission.operationId === data.operationId &&
				plan.submission.requestDigest === data.requestDigest &&
				isJsonString(data.reason)
			) {
				plan.submission.stopped = data.reason;
				plan.submission.at = event.ts;
			}
			return;
		}
		const verb = reviewAction(type);
		if (verb || type === "release.PlanAccepted") {
			const id = digest(data.releaseId);
			const release = id ? releases.get(id) : undefined;
			const plan = objectAt(data, "plan");
			const previous = plans.get(planId);
			if (
				!id ||
				!release ||
				!plan ||
				plan.app !== release.app ||
				plan.tenant !== tenant ||
				plan.releaseId !== id ||
				release.withdrawn ||
				(previous && previous.releaseId !== id) ||
				streamId !==
					(verb
						? `cd-release-controller-${planId}`
						: `cd-release-generation-${hash([tenant, release.app])}`)
			)
				return;
			const { planDigest, ...snapshot } = plan;
			const generation = count(plan.generation);
			const expiresAt = count(plan.expiresAt);
			if (
				planDigest !== planId ||
				planIdentity(snapshot) !== planId ||
				generation === undefined ||
				expiresAt === undefined ||
				(!verb &&
					(generation + 1 !== data.generation ||
						data.generation !== seq ||
						(previous && previous.review !== "approved"))) ||
				(verb === "propose" && (previous || seq !== 1)) ||
				((verb === "approve" || verb === "reject") &&
					(seq !== 2 || previous?.review !== "proposed")) ||
				!Array.isArray(plan.assignments) ||
				!plan.assignments.length ||
				plan.assignments.length > 1024
			)
				return;
			const desired = [];
			const steps = new Map<string, StepView>();
			for (const raw of plan.assignments) {
				const target = isJsonObject(raw) ? assignment(raw, release) : undefined;
				if (
					!target ||
					!release.bindings.some((b) => b.key === target.memberKey)
				)
					return;
				const configDigest = isJsonObject(raw)
					? digest(raw.configDigest)
					: undefined;
				if (steps.has(target.stepId) || !configDigest || !target.operation)
					return;
				const operationId = releaseOperationId({
					plan: { tenant, planDigest: planId, generation, expiresAt },
					targetId: target.targetId,
					stepId: target.stepId,
					action: target.operation,
				});
				steps.set(target.stepId, { configDigest, operationId, startedAt: 0 });
				desired.push(target);
			}
			let review: PlanEntry["review"] = "accepted";
			if (verb) {
				const actors = reviewActors(event.actor);
				const operationId = digest(data.operationId);
				if (
					!actors ||
					!operationId ||
					!digest(data.requestDigest) ||
					!desired.some(
						({ targetId, stepId }) =>
							releaseOperationId({
								plan: { tenant, planDigest: planId, generation, expiresAt },
								targetId,
								stepId,
								action: verb,
							}) === operationId,
					)
				)
					return;
				if (verb === "propose") {
					proposers.set(planId, actors);
					review = "proposed";
				} else {
					const proposer = proposers.get(planId);
					if (!proposer || [...actors].some((actor) => proposer.has(actor)))
						return;
					proposers.delete(planId);
					review = verb === "approve" ? "approved" : "rejected";
				}
			}
			if (review === "accepted" && trails) {
				for (const target of desired) {
					const freight = release.bindings.find(
						(b) => b.key === target.memberKey,
					)?.freightId;
					const key =
						desired.length === 1
							? planId
							: steps.get(target.stepId)?.operationId;
					if (key && freight)
						trails.accept(
							target,
							planId,
							key,
							id,
							freight,
							steps.get(target.stepId)?.operationId,
						);
				}
			}
			plans.set(planId, {
				steps,
				rolloutVersion: 0,
				paused: false,
				review,
				releaseId: id,
				planId,
				generation,
				expiresAt,
				desired,
			});
			const item = { ...common, releaseId: id, planId };
			release.timeline.push(item);
			return item;
		}
		const plan = plans.get(planId);
		if (type === "release.StepObserved" || type === "release.ControlChanged") {
			if (
				plan?.review !== "accepted" ||
				streamId !== `cd-release-rollout-${hash([tenant, planId])}` ||
				seq !== plan.rolloutVersion + 1
			)
				return;
			const release = releases.get(plan.releaseId);
			if (!release || release.withdrawn) return;
			let linked: Digest | undefined;
			if (type === "release.ControlChanged") {
				if (
					(data.paused !== true && data.paused !== false) ||
					data.paused === plan.paused
				)
					return;
				plan.paused = data.paused;
			} else {
				const id = safeText(data.stepId);
				const target = plan.desired.find((item) => item.stepId === id);
				const step = id && plan.steps.get(id);
				const status = RELEASE_ROLLOUT_STATUSES.find(
					(code) => code === data.status,
				);
				const startedAt = count(data.startedAt);
				if (
					!step ||
					!target ||
					!status ||
					status === "PAUSED" ||
					plan.paused ||
					step.status === "READY" ||
					step.status === "HEALTH_BREACH" ||
					startedAt === undefined ||
					startedAt > reader.ctx.now() ||
					(step.startedAt !== 0 && startedAt !== step.startedAt) ||
					(data.targetId !== undefined && data.targetId !== target.targetId) ||
					(data.operationId !== undefined &&
						data.operationId !== step.operationId)
				)
					return;
				const operation = operations.get(step.operationId);
				const observed =
					status === "READY" ||
					status === "HEALTH_BREACH" ||
					status === "PENDING";
				if (
					(operation && operation.requestDigest !== step.configDigest) ||
					(observed &&
						(!startedAt ||
							operation?.state !== "accepted" ||
							!operation.evidenceDigest ||
							target.dependencyIds.some(
								(dep) => plan.steps.get(dep)?.status !== "READY",
							)))
				)
					return;
				step.status = status;
				step.startedAt = startedAt;
				linked = operation?.operationId;
			}
			plan.rolloutVersion = seq;
			const entry = { ...common, releaseId: plan.releaseId, planId };
			const item = linked ? { ...entry, operationId: linked } : entry;
			release.timeline.push(item);
			return item;
		}
		const state = opState(type);
		const targetId = digest(data.targetId);
		const stepId = safeText(data.stepId);
		const action = safeText(data.action);
		const operationId = digest(data.operationId);
		const requestDigest = digest(data.requestDigest);
		const fence = stringAt(data, "fence");
		const evidenceDigest = digest(data.evidenceDigest);
		if (
			!state ||
			plan?.review !== "accepted" ||
			!targetId ||
			!stepId ||
			!action ||
			!operationId ||
			!requestDigest ||
			!fence ||
			!/^[1-9][0-9]{0,38}$/u.test(fence) ||
			streamId !== `cd-operation-${operationId}` ||
			data.approvedGeneration !== plan.generation ||
			!plan.desired.some(
				(t) => t.targetId === targetId && t.stepId === stepId,
			) ||
			releaseOperationId({
				plan: {
					tenant,
					planDigest: planId,
					generation: plan.generation,
					expiresAt: plan.expiresAt,
				},
				targetId,
				stepId,
				action,
			}) !== operationId
		)
			return;
		const prior = operations.get(operationId);
		if (
			seq !== (prior?.seq ?? 0) + 1 ||
			(!prior && state !== "running") ||
			(prior &&
				(prior.state === "accepted" ||
					prior.state === "cancelled" ||
					prior.requestDigest !== requestDigest ||
					prior.fence > BigInt(fence))) ||
			(state !== "uncertain" && seq > 1 && !evidenceDigest)
		)
			return;
		const item = { ...common, releaseId: plan.releaseId, planId, operationId };
		operations.set(operationId, {
			releaseId: plan.releaseId,
			planId,
			operationId,
			targetId,
			stepId,
			action,
			state,
			at: common.at,
			seq,
			evidenceDigest,
			requestDigest,
			fence: BigInt(fence),
		});
		releases.get(plan.releaseId)?.timeline.push(item);
		return item;
	}
	return { releases, plans, operation, apply, destinations, trails };
}
