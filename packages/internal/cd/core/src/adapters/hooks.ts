import type { DurableEventStore, HttpTransport, JsonObject } from "@hobo/core";
import { createSagaStepEmittedEvent } from "@hobo/data-events";
import {
	HookKind,
	HookPoint,
	type HookRecord,
	type ReasonRecord,
} from "../_generated/cd_pb.js";
import { CD_STREAMS } from "../events.js";
import type {
	CampId,
	CdContext,
	FreightId,
	NotificationPort,
	Outcome,
	RunbookExecutor,
	TelemetrySink,
	VerifyPort,
} from "../ports.js";
import {
	appendOnce,
	canonicalJson,
	emitMetric,
	iso,
	isText,
	readStream,
	sha256Hex,
	toJsonValue,
} from "../promotion/journal.js";
import { PROMOTION_METRIC, reason } from "../promotion/reasons.js";
import { SAGA_FACT, sagaIdOf } from "../promotion/state.js";

export type HookSubject = Readonly<{
	promotionId: string;
	campId: CampId;
	freightId: FreightId;
	pipeline: string;
	node: string;
}>;

export interface HookRunner {
	run(
		input: Readonly<{
			hooks: readonly HookRecord[];
			point: HookPoint;
			subject: HookSubject;
		}>,
		ctx: CdContext,
	): Promise<Outcome<number>>;
}

export const HOOK_REASON = Object.freeze({
	runbookFailed: "hook-runbook-failed",
	suiteFailed: "hook-suite-failed",
	notifyFailed: "hook-notify-failed",
	unknownKind: "hook-kind-unknown",
} as const);

const POINT_NAME: ReadonlyMap<HookPoint, string> = new Map([
	[HookPoint.BEFORE_APPLY, "before-apply"],
	[HookPoint.AFTER_CONVERGED, "after-converged"],
	[HookPoint.AFTER_QUALIFIED, "after-qualified"],
	[HookPoint.ON_FAILURE, "on-failure"],
]);

export function hookPointName(point: HookPoint): string {
	return POINT_NAME.get(point) ?? "unspecified";
}

const FORWARDED_REASON_CODES: ReadonlySet<string> = new Set([
	...Object.values(HOOK_REASON),
	"compose-runbook-unconfigured",
	"compose-suite-unconfigured",
]);

function forwardedCodes(
	reasons: readonly ReasonRecord[],
	point: HookPoint,
	subject: HookSubject,
): ReasonRecord[] {
	return reasons.flatMap((forwarded) =>
		FORWARDED_REASON_CODES.has(forwarded.code)
			? [
					reason(
						forwarded.code,
						`A hook reported ${forwarded.code} at ${hookPointName(point)}.`,
						"Inspect the hook's own report for the cause.",
						subject.campId,
					),
				]
			: [],
	);
}

export function createHookRunner(
	d: Readonly<{
		store?: DurableEventStore;
		runbooks: RunbookExecutor;
		suites: VerifyPort;
		notify: NotificationPort;
		telemetry: TelemetrySink;
	}>,
): HookRunner {
	async function runOne(
		hook: HookRecord,
		point: HookPoint,
		subject: HookSubject,
		idempotencyKey: string,
		ctx: CdContext,
	): Promise<readonly ReasonRecord[] | undefined> {
		const args: JsonObject = {
			idempotencyKey,
			promotionId: subject.promotionId,
			campId: subject.campId,
			freightId: subject.freightId,
			pipeline: subject.pipeline,
			node: subject.node,
			point: hookPointName(point),
		};
		switch (hook.kind) {
			case HookKind.RUNBOOK: {
				const result = await d.runbooks.run({ path: hook.ref, args }, ctx);
				if (result.ok) return [];
				return [
					reason(
						HOOK_REASON.runbookFailed,
						`A runbook hook failed at ${hookPointName(point)}.`,
						"Fix the runbook or the condition it checks; the promotion retries the hook on its next tick.",
						subject.campId,
					),
					...forwardedCodes(result.reasons, point, subject),
				];
			}
			case HookKind.SUITE: {
				const result = await d.suites.run(
					{
						suite: hook.ref,
						idempotencyKey,
						campId: subject.campId,
						freightId: subject.freightId,
					},
					ctx,
				);
				if (result.ok) return [];
				return [
					reason(
						HOOK_REASON.suiteFailed,
						`A verification suite hook failed at ${hookPointName(point)}.`,
						"Inspect the suite report; promote Freight that passes it.",
						subject.campId,
					),
					...forwardedCodes(result.reasons, point, subject),
				];
			}
			case HookKind.NOTIFY: {
				try {
					await d.notify.notify(
						{
							channel: hook.ref,
							subject: `${subject.promotionId}/${subject.campId}`,
							body: args,
						},
						ctx,
					);
				} catch (error) {
					emitMetric(d.telemetry, {
						name: PROMOTION_METRIC.hookRun,
						atMs: ctx.now(),
						attributes: {
							kind: "notify",
							point: hookPointName(point),
							outcome: "error",
						},
					});
					void error;
					return undefined;
				}
				return [];
			}
			default:
				return [
					reason(
						HOOK_REASON.unknownKind,
						`hook ${hook.ref} has no kind`,
						"Declare the hook as RUNBOOK, NOTIFY or SUITE in the pipeline.",
						subject.campId,
					),
				];
		}
	}

	return {
		async run({ hooks, point, subject }, ctx) {
			const due = hooks.filter((hook) => hook.point === point);
			const failures: ReasonRecord[] = [];
			const streamId = CD_STREAMS.promotion(subject.promotionId);
			const completed = new Set<string>();
			if (d.store && due.length) {
				for (const event of await readStream(d.store, streamId)) {
					const key = event.meta?.idempotencyKey;
					if (
						event.tenant === ctx.tenant &&
						event.type === SAGA_FACT.stepEmitted &&
						isText(key)
					)
						completed.add(key);
				}
			}
			for (const [index, hook] of due.entries()) {
				const idempotencyKey = sha256Hex(
					canonicalJson({
						tenant: ctx.tenant,
						subject,
						point,
						index,
						kind: hook.kind,
						ref: hook.ref,
					}),
				);
				const key = `hook:${idempotencyKey}`;
				if (completed.has(key)) continue;
				let failure: readonly ReasonRecord[] = [];
				try {
					const result = await runOne(
						hook,
						point,
						subject,
						idempotencyKey,
						ctx,
					);
					if (!result) continue;
					failure = result;
				} catch {
					failure = [
						reason(
							hook.kind === HookKind.SUITE
								? HOOK_REASON.suiteFailed
								: HOOK_REASON.runbookFailed,
							`A hook could not run at ${hookPointName(point)}.`,
							"Fix the hook target; the promotion retries the hook on its next tick.",
							subject.campId,
						),
					];
				}
				if (d.store && !failure.length) {
					const event = await appendOnce({
						store: d.store,
						streamId,
						type: SAGA_FACT.stepEmitted,
						data: toJsonValue(
							createSagaStepEmittedEvent({
								sagaId: sagaIdOf(subject.promotionId),
								step: `${subject.campId}|${key}`,
								emittedType: hookPointName(point),
							}).data,
						),
						tenant: ctx.tenant,
						actor: ctx.principal,
						idempotencyKey: key,
					});
					if (!event && point !== HookPoint.ON_FAILURE)
						throw new Error("Cannot record the completed promotion hook");
				}
				emitMetric(d.telemetry, {
					name: PROMOTION_METRIC.hookRun,
					atMs: ctx.now(),
					attributes: {
						kind: HookKind[hook.kind] ?? "UNSPECIFIED",
						point: hookPointName(point),
						outcome: failure.length > 0 ? "failed" : "ok",
					},
				});
				if (failure.length > 0) {
					failures.push(...failure);
					if (point !== HookPoint.ON_FAILURE) break;
				}
			}
			if (point === HookPoint.ON_FAILURE || failures.length === 0)
				return { ok: true, value: due.length };
			return { ok: false, reasons: failures };
		},
	};
}

export const NOTIFY_EVENT_TYPE =
	"dev.cdeventsx.hobo.promotion.hook.notified" as const;

export function createCloudEventsNotifier(
	d: Readonly<{
		http: HttpTransport;
		endpoint: (channel: string) => string | undefined;
		source: string;
		timeoutMs?: number;
	}>,
): NotificationPort {
	return {
		async notify(input, ctx) {
			const url = d.endpoint(input.channel);
			if (!url)
				throw new Error(`no endpoint configured for channel ${input.channel}`);
			const event = {
				specversion: "1.0",
				id: sha256Hex(
					canonicalJson({
						channel: input.channel,
						subject: input.subject,
						data: input.body,
					}),
				),
				source: d.source,
				type: NOTIFY_EVENT_TYPE,
				subject: input.subject,
				time: iso(ctx.now()),
				datacontenttype: "application/json",
				data: input.body,
			};
			const response = await d.http({
				method: "POST",
				url,
				headers: {
					"content-type": "application/cloudevents+json; charset=utf-8",
				},
				body: JSON.stringify(event),
				timeoutMs: d.timeoutMs ?? 5_000,
				maxResponseBytes: 65_536,
			});
			if (response.status < 200 || response.status >= 300)
				throw new Error(`notification endpoint answered ${response.status}`);
		},
	};
}
