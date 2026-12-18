import { create, fromJsonString } from "@bufbuild/protobuf";
import {
	type JobFact,
	JobFactSchema,
	type MachineAdvert,
	MachineAdvertSchema,
	type ProviderHealthRecord,
	ProviderHealthRecordSchema,
	ProviderOutcomeRecordSchema,
	type RelayJobAnswer,
	RelayJobAnswerSchema,
	type RelayJobMessage,
	RelayJobMessageSchema,
	type RelayJobValue,
	type RunFact,
	RunFactSchema,
	type RunnerRouteEvent,
	RunnerRouteEventSchema,
	type StepFact,
	StepFactSchema,
} from "../_generated/relay_job_pb.js";
import {
	type RunnerRouteRequest,
	RunnerRouteRequestSchema,
} from "../_generated/runner_route_pb.js";
import type {
	InsightConclusion,
	InsightJob,
	InsightRun,
	InsightStep,
} from "../insights/types.js";
import type { ProviderHealth } from "./health.js";
import { relayInputLabels } from "./inputs.js";
import { MACHINE_SHARING, type MachineCandidate } from "./machines.js";
import { type RunnerStepCatalog, runnerStepKey } from "./providers.js";

export const RELAY_LABEL = "hobo-relay";

export type RelayJobsConfig = Readonly<{ answer: boolean; label: string }>;
export const DEFAULT_RELAY_JOBS: RelayJobsConfig = Object.freeze({
	answer: false,
	label: RELAY_LABEL,
});

export type RelayJobInputName = string;

export const RELAY_JOB_OUTPUTS = [
	"runner",
	"step",
	"outcome",
	"reason",
] as const;
export type RelayJobOutputName = (typeof RELAY_JOB_OUTPUTS)[number];

export const RELAY_CHECK_STEP_SUFFIXES = [
	"/checks/pr-title",
	"/checks/lint",
] as const;

export const RUNNER_ROUTE_EVENT_TYPES = [
	"runner.route.Requested",
	"runner.route.Decided",
] as const;
export type RunnerRouteEventType = (typeof RUNNER_ROUTE_EVENT_TYPES)[number];

export const RELAY_EVENT_TYPES = [
	...RUNNER_ROUTE_EVENT_TYPES,
	"machine.connected",
	"machine.disconnected",
	"machine.paused",
	"machine.resumed",
	"machine.sharing_changed",
	"machine.removed",
	"machine.taken_over",
	"job.retried",
	"check.completed",
] as const;
export type RelayEventType = (typeof RELAY_EVENT_TYPES)[number];

export const RELAY_MODES = ["relay"] as const;
export type RelayMode = (typeof RELAY_MODES)[number];

export const RELAY_JOB_CONCLUSIONS = ["succeeded", "failed"] as const;
export type RelayJobConclusion = (typeof RELAY_JOB_CONCLUSIONS)[number];

export const RELAY_ANNOTATION_LEVELS = ["error", "warning", "notice"] as const;

export const MACHINE_ISOLATIONS = ["container", "host"] as const;
export type MachineIsolation = (typeof MACHINE_ISOLATIONS)[number];
export const MACHINE_OSES = ["linux", "macos", "windows"] as const;
export const MACHINE_ARCHES = ["x64", "arm64", "arm"] as const;

export const RELAY_CI_COMMANDS = [
	"machine",
	"runners",
	"activity",
	"usage",
	"performance",
	"provider-health",
	"relay",
] as const;

export const RELAY_READ_API_PATHS = [
	"/ci/accounts/self/runner-order",
	"/ci/accounts/self/routes",
	"/ci/accounts/self/machines",
	"/ci/accounts/self/runs",
	"/ci/accounts/self/signals",
	"/ci/accounts/self/job-times",
	"/ci/accounts/self/usage",
	"/ci/accounts/self/runs/{id}/{attempt}/jobs",
] as const;

export const RELAY_MCP_TOOLS = [
	"get_runner_order",
	"explain_route",
	"list_route_decisions",
	"list_machines",
	"get_signals",
	"get_job_times",
	"get_run_failures",
	"get_usage",
] as const;

export const PARITY_SCORECARD_PATH = "docs/ci/parity-scorecard.md";

export function parityTags(
	caseId: string,
	tier: "t2" | "t3",
): readonly string[] {
	return ["@parity", `@${caseId}`, `@${tier}`];
}

const INSIGHT_CONCLUSIONS: readonly InsightConclusion[] = [
	"success",
	"failure",
	"cancelled",
	"skipped",
	"timed_out",
	"unknown",
];

const REPOSITORY = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/u;
const JOB_ID = /^[A-Za-z_][A-Za-z0-9_-]{0,99}$/u;
const EVENT = /^[a-z_]{1,60}$/u;
const VALUE_NAME = /^[a-z][a-z0-9_-]{0,63}$/u;
const USER_ID = /^[0-9]{1,20}$/u;

declare const parsedRelayRecord: unique symbol;

export type ParsedRelayRecord<T> = T & { readonly [parsedRelayRecord]: true };

export class RelayRecordRejection extends Error {
	override readonly name = "RelayRecordRejection";
}

function need(ok: boolean, problem: string): void {
	if (!ok) throw new RelayRecordRejection(problem);
}

function oneOf<T extends string>(
	values: readonly T[],
	value: string,
): value is T {
	return values.some((entry) => entry === value);
}

function freezeValues(values: readonly RelayJobValue[]): void {
	for (const value of values) Object.freeze(value);
	Object.freeze(values);
}

function assertFrozenRelayRecord<T>(
	value: T,
): asserts value is ParsedRelayRecord<T> {
	if (!Object.isFrozen(value))
		throw new RelayRecordRejection("a parsed relay record must be frozen");
}

function branded<T>(value: T): ParsedRelayRecord<T> {
	assertFrozenRelayRecord(value);
	return value;
}

function valueNamesProblem(
	values: readonly RelayJobValue[],
	what: string,
): string | undefined {
	const seen = new Set<string>();
	for (const value of values) {
		if (!VALUE_NAME.test(value.name))
			return `${what} "${value.name}" is not a lower-case name`;
		if (seen.has(value.name)) return `${what} "${value.name}" appears twice`;
		seen.add(value.name);
	}
	return undefined;
}

export function defineRelayJobMessage(
	message: RelayJobMessage,
): ParsedRelayRecord<RelayJobMessage> {
	need(message.jobId.length > 0, "a relay job message needs a job id");
	need(message.planId.length > 0, "a relay job message needs a plan id");
	need(REPOSITORY.test(message.repository), "repository is owner/name");
	need(
		Number.isSafeInteger(message.runId) && message.runId > 0,
		"runId is a positive integer",
	);
	need(
		message.runAttempt >= 1 && message.runAttempt <= 1000,
		"runAttempt is 1 to 1000",
	);
	need(JOB_ID.test(message.job), "job is a workflow job id");
	need(EVENT.test(message.event), "event is an event name");
	for (const id of [message.actorId, message.triggeringActorId])
		need(id === "" || USER_ID.test(id), "an actor id is a numeric user id");
	const problem = valueNamesProblem(message.inputs, "relay input");
	need(problem === undefined, problem ?? "");
	freezeValues(message.inputs);
	for (const step of message.steps) {
		for (const value of step.inputs) Object.freeze(value);
		Object.freeze(step.inputs);
		Object.freeze(step);
	}
	Object.freeze(message.steps);
	return branded(Object.freeze(message));
}

export function parseRelayJobMessage(
	json: string,
): ParsedRelayRecord<RelayJobMessage> {
	return defineRelayJobMessage(fromJsonString(RelayJobMessageSchema, json));
}

export function defineRelayJobAnswer(
	answer: RelayJobAnswer,
): ParsedRelayRecord<RelayJobAnswer> {
	need(answer.jobId.length > 0, "a relay job answer needs a job id");
	need(answer.planId.length > 0, "a relay job answer needs a plan id");
	need(
		oneOf(RELAY_JOB_CONCLUSIONS, answer.conclusion),
		'conclusion is "succeeded" or "failed"',
	);
	need(
		answer.conclusion !== "failed" || answer.annotations.length > 0,
		"a failed answer carries at least one annotation saying why",
	);
	for (const note of answer.annotations) {
		need(
			oneOf(RELAY_ANNOTATION_LEVELS, note.level),
			'an annotation level is "error", "warning" or "notice"',
		);
		need(note.message.length > 0, "an annotation needs a message");
		Object.freeze(note);
	}
	Object.freeze(answer.annotations);
	const problem = valueNamesProblem(answer.outputs, "relay output");
	need(problem === undefined, problem ?? "");
	freezeValues(answer.outputs);
	return branded(Object.freeze(answer));
}

export function parseRelayJobAnswer(
	json: string,
): ParsedRelayRecord<RelayJobAnswer> {
	return defineRelayJobAnswer(fromJsonString(RelayJobAnswerSchema, json));
}

export function defineRunnerRouteEvent(
	event: RunnerRouteEvent,
): ParsedRelayRecord<RunnerRouteEvent> {
	need(
		oneOf(RUNNER_ROUTE_EVENT_TYPES, event.type),
		"type is runner.route.Requested or runner.route.Decided",
	);
	need(event.accountId.length > 0, "a route event needs an account id");
	need(
		Number.isSafeInteger(event.atMs) && event.atMs > 0,
		"atMs is epoch milliseconds",
	);
	need(event.request !== undefined, "a route event carries its request");
	need(
		(event.type === "runner.route.Decided") === (event.decision !== undefined),
		"a decision is on runner.route.Decided and nowhere else",
	);
	need(oneOf(RELAY_MODES, event.mode), 'mode is "relay"');
	need(event.node.length > 0, "a route event names the node that answered");
	return branded(Object.freeze(event));
}

export function parseRunnerRouteEvent(
	json: string,
): ParsedRelayRecord<RunnerRouteEvent> {
	return defineRunnerRouteEvent(fromJsonString(RunnerRouteEventSchema, json));
}

export function defineMachineAdvert(
	advert: MachineAdvert,
): ParsedRelayRecord<MachineAdvert> {
	need(advert.id.length > 0, "a machine needs an id");
	need(advert.accountId.length > 0, "a machine names the account it serves");
	need(advert.name.length > 0, "a machine needs a name");
	need(advert.runsOn.length > 0, "a machine needs its runs-on label");
	need(oneOf(MACHINE_OSES, advert.os), "os is linux, macos or windows");
	need(oneOf(MACHINE_ARCHES, advert.arch), "arch is x64, arm64 or arm");
	need(advert.slots >= 1 && advert.slots <= 1000, "slots is 1 to 1000");
	need(advert.busy <= 1000, "busy is at most 1000");
	need(
		oneOf(MACHINE_SHARING, advert.sharing),
		'sharing is "only_me" or "anyone"',
	);
	need(USER_ID.test(advert.ownerId), "ownerId is a numeric user id");
	need(advert.ownerLogin.length > 0, "a machine names its owner's login");
	need(
		advert.repository === "" || REPOSITORY.test(advert.repository),
		"repository is owner/name",
	);
	need(advert.signerKeyId.length > 0, "a machine names its signing key");
	need(
		oneOf(MACHINE_ISOLATIONS, advert.isolation),
		'isolation is "container" or "host"',
	);
	Object.freeze(advert.labels);
	return branded(Object.freeze(advert));
}

export function parseMachineAdvert(
	json: string,
): ParsedRelayRecord<MachineAdvert> {
	return defineMachineAdvert(fromJsonString(MachineAdvertSchema, json));
}

export function machineCandidate(
	advert: MachineAdvert,
	known: Readonly<{ online: boolean; ownerCanRead: boolean }>,
): MachineCandidate {
	return {
		id: advert.id,
		name: advert.name,
		runsOn: advert.runsOn,
		labels: advert.labels,
		online: known.online,
		paused: advert.paused,
		slots: advert.slots,
		busy: advert.busy,
		sharing: advert.sharing === "anyone" ? "anyone" : "only_me",
		ownerId: advert.ownerId,
		ownerCanRead: known.ownerCanRead,
		lastPickedAtMs: advert.lastPickedAtMs,
		repository: advert.repository === "" ? undefined : advert.repository,
	};
}

export function defineProviderHealthRecord(
	record: ProviderHealthRecord,
): ParsedRelayRecord<ProviderHealthRecord> {
	need(
		/^[a-z-]+:.+$/u.test(record.key),
		"key is provider:label, as providerHealthKey makes it",
	);
	need(
		record.outcomes.length <= 16,
		"a health record keeps at most 16 outcomes",
	);
	for (const outcome of record.outcomes) Object.freeze(outcome);
	Object.freeze(record.outcomes);
	return branded(Object.freeze(record));
}

export function parseProviderHealthRecord(
	json: string,
): ParsedRelayRecord<ProviderHealthRecord> {
	return defineProviderHealthRecord(
		fromJsonString(ProviderHealthRecordSchema, json),
	);
}

export function providerHealthRecord(
	key: string,
	health: ProviderHealth,
): ParsedRelayRecord<ProviderHealthRecord> {
	return defineProviderHealthRecord(
		create(ProviderHealthRecordSchema, {
			key,
			outcomes: health.outcomes.map((outcome) =>
				create(ProviderOutcomeRecordSchema, outcome),
			),
			trippedAtMs: health.trippedAtMs,
			backoffMs: health.backoffMs,
			nextTrialAtMs: health.nextTrialAtMs,
			trialStartedAtMs: health.trialStartedAtMs,
		}),
	);
}

export function providerHealthOf(record: ProviderHealthRecord): ProviderHealth {
	return {
		outcomes: record.outcomes.map((outcome) => ({
			atMs: outcome.atMs,
			started: outcome.started,
		})),
		trippedAtMs: record.trippedAtMs,
		backoffMs: record.backoffMs,
		nextTrialAtMs: record.nextTrialAtMs,
		trialStartedAtMs: record.trialStartedAtMs,
	};
}

function conclusion(text: string): InsightConclusion {
	return INSIGHT_CONCLUSIONS.find((entry) => entry === text) ?? "unknown";
}

export function defineRunFact(run: RunFact): ParsedRelayRecord<RunFact> {
	need(Number.isSafeInteger(run.id) && run.id > 0, "id is a run id");
	need(run.attempt >= 1, "attempt starts at 1");
	need(REPOSITORY.test(run.repository), "repository is owner/name");
	need(/^[0-9a-f]{40}$/u.test(run.headSha), "headSha is a commit sha");
	const known = (text: string): boolean => oneOf(INSIGHT_CONCLUSIONS, text);
	need(known(run.conclusion), `unknown run conclusion "${run.conclusion}"`);
	for (const job of run.jobs) {
		need(known(job.conclusion), `unknown job conclusion "${job.conclusion}"`);
		for (const step of job.steps) {
			need(
				known(step.conclusion),
				`unknown step conclusion "${step.conclusion}"`,
			);
			need(step.number >= 1, "a step number starts at 1");
			Object.freeze(step);
		}
		Object.freeze(job.steps);
		Object.freeze(job.labels);
		Object.freeze(job.needs);
		Object.freeze(job);
	}
	Object.freeze(run.jobs);
	Object.freeze(run.changedPaths);
	return branded(Object.freeze(run));
}

export function parseRunFact(json: string): ParsedRelayRecord<RunFact> {
	return defineRunFact(fromJsonString(RunFactSchema, json));
}

function insightStep(step: StepFact): InsightStep {
	return {
		name: step.name,
		number: step.number,
		conclusion: conclusion(step.conclusion),
		...(step.startedAtMs === undefined
			? undefined
			: { startedAtMs: step.startedAtMs }),
		...(step.completedAtMs === undefined
			? undefined
			: { completedAtMs: step.completedAtMs }),
	};
}

function insightJob(job: JobFact): InsightJob {
	return {
		id: job.id,
		name: job.name,
		labels: job.labels,
		...(job.runnerName === undefined
			? undefined
			: { runnerName: job.runnerName }),
		...(job.runnerGroup === undefined
			? undefined
			: { runnerGroup: job.runnerGroup }),
		conclusion: conclusion(job.conclusion),
		queuedAtMs: job.queuedAtMs,
		...(job.startedAtMs === undefined
			? undefined
			: { startedAtMs: job.startedAtMs }),
		...(job.completedAtMs === undefined
			? undefined
			: { completedAtMs: job.completedAtMs }),
		steps: job.steps.map(insightStep),
		...(job.needs.length === 0 ? undefined : { needs: job.needs }),
		billed: job.billed,
		...(job.relay ? { relay: true } : undefined),
	};
}

export function insightRunOf(run: RunFact): InsightRun {
	return {
		id: run.id,
		attempt: run.attempt,
		repository: run.repository,
		workflow: run.workflow,
		workflowPath: run.workflowPath,
		event: run.event,
		branch: run.branch,
		defaultBranch: run.defaultBranch,
		headSha: run.headSha,
		actor: run.actor,
		conclusion: conclusion(run.conclusion),
		createdAtMs: run.createdAtMs,
		...(run.completedAtMs === undefined
			? undefined
			: { completedAtMs: run.completedAtMs }),
		jobs: run.jobs.map(insightJob),
		...(run.changedPaths.length === 0
			? undefined
			: { changedPaths: run.changedPaths }),
		...(run.title === undefined ? undefined : { title: run.title }),
	};
}

export function runFactOf(run: InsightRun): ParsedRelayRecord<RunFact> {
	return defineRunFact(
		create(RunFactSchema, {
			id: run.id,
			attempt: run.attempt,
			repository: run.repository,
			workflow: run.workflow,
			workflowPath: run.workflowPath,
			event: run.event,
			branch: run.branch,
			defaultBranch: run.defaultBranch,
			headSha: run.headSha,
			actor: run.actor,
			conclusion: run.conclusion,
			createdAtMs: run.createdAtMs,
			completedAtMs: run.completedAtMs,
			jobs: run.jobs.map((job) =>
				create(JobFactSchema, {
					id: job.id,
					name: job.name,
					labels: [...job.labels],
					runnerName: job.runnerName,
					runnerGroup: job.runnerGroup,
					conclusion: job.conclusion,
					queuedAtMs: job.queuedAtMs,
					startedAtMs: job.startedAtMs,
					completedAtMs: job.completedAtMs,
					steps: job.steps.map((step) => create(StepFactSchema, step)),
					needs: [...(job.needs ?? [])],
					billed: job.billed,
					relay: job.relay ?? false,
				}),
			),
			changedPaths: [...(run.changedPaths ?? [])],
			title: run.title,
		}),
	);
}

export function relayJobInput(
	message: RelayJobMessage,
	name: RelayJobInputName,
): string | undefined {
	return message.inputs.find((input) => input.name === name)?.value;
}

export function relayRouteRequest(
	catalog: RunnerStepCatalog,
	message: RelayJobMessage,
): RunnerRouteRequest {
	return create(RunnerRouteRequestSchema, {
		repository: message.repository,
		private: message.private,
		fork: message.fork,
		event: message.event,
		runId: BigInt(message.runId),
		runAttempt: message.runAttempt,
		job: message.job,
		inputs: message.inputs.flatMap((input) => {
			const key = runnerStepKey(catalog, input.name);
			const labels = relayInputLabels(input.value);
			return key && labels.length > 0 ? [{ key, labels: [...labels] }] : [];
		}),
		actorId: message.actorId,
		triggeringActorId: message.triggeringActorId,
		workflowRef: message.workflowRef,
	});
}

export function isRelayCheckStep(uses: string): boolean {
	const path = uses.split("@")[0] ?? "";
	return RELAY_CHECK_STEP_SUFFIXES.some((suffix) => path.endsWith(suffix));
}
