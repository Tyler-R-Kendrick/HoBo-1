import { createHash } from "node:crypto";
import { create, type JsonValue, toJson } from "@bufbuild/protobuf";
import type { EventInput, HttpTransport } from "@hobo/core";
import { isString } from "effect/Predicate";
import {
	type CheckOutcomeRecord,
	Cohort,
	type EvidenceObservationRecord,
	EvidenceObservationRecordSchema,
	type HealthQueryRecord,
	HealthSourceKind,
	type ReasonRecord,
	ReconcileStatus,
	type VerificationResultRecord,
	VerificationResultRecordSchema,
	type VerificationSpecRecord,
	VerificationSpecRecordSchema,
	VerificationVerdict,
} from "../_generated/cd_pb.js";
import { CD_EVENTS, CD_STREAMS } from "../events.js";
import type {
	CdBase,
	CdContext,
	DesiredStateReader,
	HealthSource,
	OtelAttributes,
	TelemetrySink,
	VerificationDeployment,
	VerificationEngine,
	VerificationId,
	VerifyPort,
} from "../ports.js";
import { emitMetrics } from "../telemetry/advisory.js";
import { evaluateVerification, thresholdCohort } from "./evaluate.js";
import {
	evidenceBody,
	foldVerification,
	resultBody,
	startedBody,
	type VerificationState,
} from "./journal.js";
import { isJsonObject, isJsonString, jsonOf } from "./json.js";
import { probeDue, runProbe } from "./probes.js";
import { reason } from "./reasons.js";
import {
	comparisonCheckId,
	type ParsedVerificationSpec,
	parseVerificationSpec,
	probeCheckId,
	READINESS_SUITE,
	suiteCheckId,
	thresholdCheckId,
} from "./spec.js";

export type VerificationEngineDeps = CdBase &
	Readonly<{
		desired?: Pick<DesiredStateReader, "current" | "status">;
		sources: readonly HealthSource[];
		suites: VerifyPort;
		http: HttpTransport;
		telemetry?: TelemetrySink;
	}>;

async function readiness(
	desired: VerificationEngineDeps["desired"],
	state: VerificationState,
) {
	const current = await desired?.current(state.campId);
	const observed = await desired?.status(state.campId);
	const ok = Boolean(
		state.deployment?.setId &&
			current?.campId === state.campId &&
			current.setId === state.deployment.setId &&
			current.freightId === state.freightId &&
			observed?.campId === state.campId &&
			observed.setId === current.setId &&
			observed.status === ReconcileStatus.CONVERGED,
	);
	return {
		ok,
		reasons: ok
			? []
			: [
					reason(
						"verification-suite-failed",
						"The Camp has not converged on the requested Set and Freight.",
						state.campId,
					),
				],
	};
}

const PERMANENT_SOURCE_CODES: ReadonlySet<string> = new Set([
	"health-source-unconfigured",
	"health-source-endpoint-invalid",
	"health-source-query-invalid",
	"health-source-cohort-label-missing",
]);

function sourceName(kind: HealthSource["kind"]): string {
	return isString(kind) ? kind : HealthSourceKind[kind];
}

function iso(ms: number): string {
	return new Date(ms).toISOString();
}

function verificationId(
	input: Readonly<{
		tenant: string;
		freightId: string;
		campId: string;
		cohortAware: boolean;
		spec: JsonValue;
		atMs: number;
		deployment?: VerificationDeployment;
	}>,
): VerificationId {
	const digest = createHash("sha256")
		.update(
			JSON.stringify([
				input.tenant,
				input.freightId,
				input.campId,
				input.cohortAware,
				input.spec,
				input.atMs,
				...(input.deployment
					? [input.deployment.rolloutId, input.deployment.setId]
					: []),
			]),
		)
		.digest("hex");
	return `ver-${digest.slice(0, 32)}` as VerificationId;
}

type QueryPlan = Readonly<{
	check: string;
	query: HealthQueryRecord;
	cohort: Cohort;
}>;

function queryPlan(
	spec: ParsedVerificationSpec,
	cohortAware: boolean,
): readonly QueryPlan[] {
	const plans: QueryPlan[] = [];
	for (const threshold of spec.thresholds) {
		if (threshold.query)
			plans.push({
				check: thresholdCheckId(threshold.query),
				query: threshold.query,
				cohort: thresholdCohort(cohortAware),
			});
	}
	if (cohortAware) {
		for (const comparison of spec.comparisons) {
			if (!comparison.query) continue;
			const check = comparisonCheckId(comparison.query);
			plans.push(
				{ check, query: comparison.query, cohort: Cohort.CANARY },
				{ check, query: comparison.query, cohort: Cohort.BASELINE },
			);
		}
	}
	return plans;
}

export function createVerificationEngine(
	d: VerificationEngineDeps,
): VerificationEngine {
	const sources = new Map<string | HealthSourceKind, HealthSource>();
	for (const source of d.sources) {
		if (sources.has(source.kind))
			throw new Error(`duplicate health source: ${source.kind}`);
		sources.set(source.kind, source);
	}
	function specJsonFor(input: VerificationSpecRecord): JsonValue {
		return toJson(VerificationSpecRecordSchema, input);
	}
	const running = new Map<VerificationId, VerificationState>();
	let hydrated: Promise<void> | undefined;

	const metric = (
		name: string,
		kind: "counter" | "histogram",
		value: number,
		unit: string,
		attributes: OtelAttributes,
	) => {
		if (!d.telemetry) return;
		emitMetrics(d.telemetry, [
			{ name, kind, value, unit, atMs: d.now(), attributes },
		]);
	};
	const subject = (
		state: Pick<VerificationState, "campId" | "freightId">,
	): OtelAttributes => ({
		"hobo.camp.id": state.campId,
		"hobo.freight.id": state.freightId,
	});

	async function load(
		id: VerificationId,
	): Promise<VerificationState | undefined> {
		const events = [];
		for await (const event of d.store.read(CD_STREAMS.verification(id)))
			events.push(event);
		return foldVerification(events);
	}

	async function hydrate(): Promise<void> {
		const ids = new Set<VerificationId>();
		for await (const entry of d.store.readAll({
			tenant: d.tenant,
			filter: { type: CD_EVENTS.VerificationStarted },
		})) {
			const data = jsonOf(entry.event.data);
			if (isJsonObject(data) && isJsonString(data.verificationId)) {
				ids.add(data.verificationId as VerificationId);
			}
		}
		for (const id of ids) {
			if (running.has(id)) continue;
			const state = await load(id);
			if (state && !state.result) running.set(id, state);
		}
	}

	async function append(
		state: VerificationState,
		events: EventInput[],
		ctx: CdContext,
	): Promise<void> {
		await d.store.append(CD_STREAMS.verification(state.id), events, {
			expectedSeq: state.seq,
			actor: ctx.principal,
			tenant: d.tenant,
			correlationId: state.id,
		});
	}

	function finish(
		state: VerificationState,
		atMs: number,
		verdict: VerificationVerdict,
		checks: readonly CheckOutcomeRecord[],
		reasons: readonly ReasonRecord[],
	): VerificationResultRecord {
		return create(VerificationResultRecordSchema, {
			verificationId: state.id,
			freightId: state.freightId,
			campId: state.campId,
			verdict,
			checks: [...checks],
			startedAt: iso(state.startedAtMs),
			finishedAt: iso(atMs),
			reasons: [...reasons],
		});
	}

	function completed(
		state: VerificationState,
		result: VerificationResultRecord,
	): void {
		running.delete(state.id);
		metric("hobo.cd.verification.completed", "counter", 1, "{verification}", {
			...subject(state),
			"hobo.verification.verdict": VerificationVerdict[result.verdict],
		});
		metric(
			"hobo.cd.verification.duration",
			"histogram",
			Date.parse(result.finishedAt) - state.startedAtMs,
			"ms",
			subject(state),
		);
	}

	async function advance(
		state: VerificationState,
		ctx: CdContext,
	): Promise<VerificationResultRecord | undefined> {
		const atMs = ctx.now();
		if (!state.spec) {
			const result = finish(
				state,
				atMs,
				VerificationVerdict.FAIL,
				[],
				[
					reason(
						"verification-spec-invalid",
						"the recorded spec does not parse",
					),
				],
			);
			await append(
				state,
				[{ type: CD_EVENTS.VerificationCompleted, data: resultBody(result) }],
				ctx,
			);
			completed(state, result);
			return result;
		}
		const spec = state.spec;
		const windowEndMs = state.startedAtMs + Number(spec.windowMs);
		const deadlineMs = state.startedAtMs + Number(spec.progressDeadlineMs);
		const signal = ctx.signal ?? new AbortController().signal;
		const recordedNow: EvidenceObservationRecord[] = [];

		for (const probe of spec.probes) {
			const attempts = state.evidence.filter(
				(item) => item.signal === probeCheckId(probe.name),
			);
			if (
				!probeDue({
					probe,
					attempts,
					atMs,
					windowEndMs,
					deadlineMs,
					required: spec.requiredObservations,
				})
			)
				continue;
			const observation = await runProbe(d.http, {
				probe,
				campId: state.campId,
				atMs,
			});
			recordedNow.push(observation);
			metric("hobo.cd.verification.probe.attempts", "counter", 1, "{attempt}", {
				...subject(state),
				"hobo.probe.healthy": observation.healthy,
			});
		}

		const reasons: ReasonRecord[] = [];
		const unavailable = new Set<string>();
		const sampled: EvidenceObservationRecord[] = [];
		if (atMs >= windowEndMs) {
			for (const suite of spec.suites) {
				const check = suiteCheckId(suite.suite);
				if (state.evidence.some((item) => item.signal === check)) continue;
				try {
					const outcome =
						suite.suite === READINESS_SUITE
							? await readiness(d.desired, state)
							: await d.suites.run(
									{
										suite: suite.suite,
										campId: state.campId,
										freightId: state.freightId,
									},
									ctx,
								);
					recordedNow.push(
						create(EvidenceObservationRecordSchema, {
							campId: state.campId,
							signal: check,
							healthy: outcome.ok,
							value: outcome.ok ? 1 : 0,
							observedAt: iso(atMs),
							source: "suite",
							cohort: Cohort.ALL,
						}),
					);
					if (!outcome.ok) reasons.push(...outcome.reasons);
				} catch {
					reasons.push(
						reason(
							"verification-source-unavailable",
							`suite ${suite.suite} did not complete; retrying`,
							check,
						),
					);
				}
			}

			for (const plan of queryPlan(spec, state.cohortAware)) {
				const key = plan.query.sourceRef || plan.query.source;
				const source = sources.get(key);
				if (!source) {
					reasons.push(
						reason(
							"health-source-unconfigured",
							`no ${sourceName(key)} health source is configured`,
							plan.check,
						),
					);
					continue;
				}
				let outcome: Awaited<ReturnType<HealthSource["query"]>>;
				try {
					outcome = await source.query(
						{
							query: plan.query,
							campId: state.campId,
							cohort: plan.cohort,
							fromMs: state.startedAtMs,
							toMs: windowEndMs,
							signal,
						},
						ctx,
					);
				} catch (error) {
					outcome = {
						ok: false,
						reasons: [
							reason(
								"verification-source-unavailable",
								error instanceof Error ? error.message : "health source threw",
								plan.check,
							),
						],
					};
				}
				if (!outcome.ok) {
					reasons.push(...outcome.reasons);
					const permanent = outcome.reasons.every((item) =>
						PERMANENT_SOURCE_CODES.has(item.code),
					);
					if (!permanent) unavailable.add(plan.check);
					metric(
						"hobo.cd.verification.source.failures",
						"counter",
						1,
						"{failure}",
						{
							...subject(state),
							"hobo.health_source.kind": sourceName(source.kind),
							"hobo.reason.code": outcome.reasons[0]?.code ?? "",
						},
					);
					continue;
				}
				for (const value of outcome.value.values) {
					sampled.push(
						create(EvidenceObservationRecordSchema, {
							campId: state.campId,
							signal: plan.check,
							healthy: Number.isFinite(value),
							value,
							observedAt: iso(outcome.value.toMs),
							source: sourceName(source.kind),
							cohort: plan.cohort,
						}),
					);
				}
			}
		}

		const evaluation = evaluateVerification({
			spec,
			cohortAware: state.cohortAware,
			evidence: [...state.evidence, ...recordedNow, ...sampled],
			startedAtMs: state.startedAtMs,
			atMs,
			unavailable,
		});
		const evidenceEvents = (
			records: readonly EvidenceObservationRecord[],
		): EventInput[] =>
			records.map((record) => ({
				type: CD_EVENTS.RolloutEvidenceObserved,
				data: evidenceBody(record),
			}));

		if (!evaluation.complete) {
			if (recordedNow.length > 0) {
				await append(state, evidenceEvents(recordedNow), ctx);
				running.set(state.id, {
					...state,
					evidence: [...state.evidence, ...recordedNow],
					seq: state.seq + recordedNow.length,
				});
			}
			return undefined;
		}
		const extra = reasons.filter(
			(item) =>
				!evaluation.reasons.some(
					(known) => known.code === item.code && known.subject === item.subject,
				),
		);
		const result = finish(state, atMs, evaluation.verdict, evaluation.checks, [
			...evaluation.reasons,
			...extra,
		]);
		await append(
			state,
			[
				...evidenceEvents([...recordedNow, ...sampled]),
				{ type: CD_EVENTS.VerificationCompleted, data: resultBody(result) },
			],
			ctx,
		);
		completed(state, result);
		return result;
	}

	return {
		async start(input, ctx) {
			hydrated ??= hydrate();
			await hydrated;
			const parsed = parseVerificationSpec(input.spec);
			const specJson = specJsonFor(parsed.ok ? parsed.value : input.spec);
			const specKey = JSON.stringify(specJson);
			for (const state of running.values()) {
				if (
					state.freightId === input.freightId &&
					state.campId === input.campId &&
					state.cohortAware === input.cohortAware &&
					state.deployment?.rolloutId === input.deployment?.rolloutId &&
					state.deployment?.setId === input.deployment?.setId &&
					state.spec &&
					JSON.stringify(specJsonFor(state.spec)) === specKey
				) {
					return state.id;
				}
			}
			const atMs = ctx.now();
			const id = verificationId({
				tenant: d.tenant,
				freightId: input.freightId,
				campId: input.campId,
				cohortAware: input.cohortAware,
				spec: specJson,
				atMs,
				...(input.deployment && { deployment: input.deployment }),
			});
			const existing = await load(id);
			if (existing) return id;
			const started: EventInput = {
				type: CD_EVENTS.VerificationStarted,
				data: startedBody({
					id,
					freightId: input.freightId,
					campId: input.campId,
					cohortAware: input.cohortAware,
					startedAtMs: atMs,
					spec: specJson,
					...(input.deployment && { deployment: input.deployment }),
				}),
				meta: { idempotencyKey: id },
			};
			const base: VerificationState = {
				id,
				freightId: input.freightId,
				campId: input.campId,
				cohortAware: input.cohortAware,
				...(input.deployment && { deployment: input.deployment }),
				spec: parsed.ok ? parsed.value : undefined,
				startedAtMs: atMs,
				evidence: [],
				result: undefined,
				seq: 0,
			};
			metric(
				"hobo.cd.verification.started",
				"counter",
				1,
				"{verification}",
				subject(base),
			);
			if (!parsed.ok) {
				const result = finish(
					base,
					atMs,
					VerificationVerdict.FAIL,
					[],
					parsed.reasons,
				);
				await d.store.append(
					CD_STREAMS.verification(id),
					[
						started,
						{ type: CD_EVENTS.VerificationCompleted, data: resultBody(result) },
					],
					{
						expectedSeq: 0,
						actor: ctx.principal,
						tenant: d.tenant,
						correlationId: id,
					},
				);
				completed(base, result);
				return id;
			}
			await d.store.append(CD_STREAMS.verification(id), [started], {
				expectedSeq: 0,
				actor: ctx.principal,
				tenant: d.tenant,
				correlationId: id,
			});
			running.set(id, { ...base, seq: 1 });
			return id;
		},

		async getForDeployment(id, deployment) {
			const state = await load(id);
			return state?.deployment?.rolloutId === deployment.rolloutId &&
				state.deployment.setId === deployment.setId
				? state.result
				: undefined;
		},

		async get(id) {
			const state = running.get(id) ?? (await load(id));
			if (!state) return undefined;
			if (state.result) return state.result;
			return create(VerificationResultRecordSchema, {
				verificationId: state.id,
				freightId: state.freightId,
				campId: state.campId,
				verdict: VerificationVerdict.UNSPECIFIED,
				startedAt: iso(state.startedAtMs),
			});
		},

		async tick(ctx) {
			hydrated ??= hydrate();
			await hydrated;
			const results: VerificationResultRecord[] = [];
			for (const state of [...running.values()].sort(
				(a, b) => a.startedAtMs - b.startedAtMs || a.id.localeCompare(b.id),
			)) {
				try {
					const result = await advance(state, ctx);
					if (result) results.push(result);
				} catch {
					running.delete(state.id);
					const fresh = await load(state.id).catch(() => undefined);
					if (fresh && !fresh.result) running.set(state.id, fresh);
				}
			}
			return results;
		},
	};
}
