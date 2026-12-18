import type {
	DurableEventStore,
	EventEnvelope,
	JsonObject,
	JsonValue,
	PrincipalRef,
} from "@hobo/core";
import { parseDigest } from "../artifacts/digest.js";
import { isConflict, leaseRunner } from "../fanout/journal.js";
import { refuse } from "../freight/reasons.js";
import type { CdContext, Digest, Outcome } from "../ports.js";
import {
	digestOf,
	isJsonObject,
	isText,
	toJsonValue,
} from "../promotion/journal.js";
import {
	parseReleaseActionRequest,
	parseReleaseActionResponse,
	type ReleaseActionIntent,
	type ReleaseActionPorts,
} from "./release-actions.js";

type Follow = Readonly<{
	app: string;
	tenant: string;
	store: DurableEventStore;
	holderId: string;
	restore(
		authority: Digest,
		signal: AbortSignal,
	): Promise<PrincipalRef | undefined>;
	ports: Pick<
		ReleaseActionPorts,
		"current" | "authorize" | "controller" | "role"
	>;
}>;

const leaseMs = 120000;
const running = "release.ObservationRunning";
const scheduled = "release.ObservationScheduled";
const stopped = "release.ObservationStopped";

function conflict() {
	return refuse(
		"CONFLICT",
		"A reviewed release already owns this generation",
		"Inspect its operation before reviewing a new generation",
	);
}
export function followStream(tenant: string, app: string) {
	return `cd-release-follow-${digestOf([tenant, app])}`;
}

export function acceptedReceipt(
	event: EventEnvelope,
	d: JsonObject,
	app: string,
) {
	const decision = event.data;
	if (
		event.streamId !== `cd-release-command-${d.requestRef}` ||
		event.type !== "release.CommandDecided" ||
		event.v !== 1 ||
		event.seq !== 2 ||
		!isJsonObject(decision) ||
		decision.requestDigest !== d.requestDigest ||
		decision.operationId !== d.operationId
	)
		return;
	const value = parseReleaseActionResponse(decision.response);
	if (
		value?.decision !== "accepted" ||
		value.operationId !== d.operationId ||
		value.app !== app
	)
		return;
	if (
		d.admission !== undefined &&
		(d.actor !== digestOf(event.actor) ||
			d.admission !== digestOf(value.evidenceRefs) ||
			value.evidenceRefs[0] !== d.planDigest ||
			value.evidenceRefs[1] !== d.operationId ||
			!isJsonObject(d.request) ||
			value.subjectId !== d.request.subjectId)
	)
		return;
	return value;
}

export function createReleaseContinuation({
	tenant,
	app,
	store,
	holderId,
	restore,
	ports,
}: Follow) {
	const stream = followStream(tenant, app);
	const lease = leaseRunner(store, tenant, holderId, leaseMs);
	async function head() {
		const revision = store.getStreamHead?.(stream)?.revision;
		let last: EventEnvelope | undefined;
		for await (const event of store.read(stream, revision || undefined)) {
			if (
				event.tenant !== tenant ||
				event.streamId !== stream ||
				event.v !== 1 ||
				(event.type !== scheduled &&
					event.type !== stopped &&
					event.type !== running)
			)
				throw new Error("Invalid release observation stream");
			last = event;
		}
		return last;
	}
	async function append(
		seq: number,
		actor: PrincipalRef,
		type: string,
		data: JsonValue,
	) {
		try {
			const result = await store.append(stream, [{ type, data }], {
				tenant,
				actor,
				expectedSeq: seq,
			});
			if (result.appended.length !== 1)
				throw new Error("Missing release observation receipt");
			return true;
		} catch (error) {
			if (isConflict(error)) return false;
			throw error;
		}
	}
	function identity(d: JsonValue) {
		if (!isJsonObject(d)) throw new Error("Invalid release observation");
		return {
			operationId: d.operationId,
			requestDigest: d.requestDigest,
			generation: d.generation,
			...(d.planDigest ? { planDigest: d.planDigest } : undefined),
		};
	}
	async function stop(
		seq: number,
		data: JsonValue,
		actor: PrincipalRef,
		reason: string,
	) {
		await append(
			seq,
			actor,
			stopped,
			toJsonValue({ ...identity(data), reason }),
		);
	}
	function schedule(
		command: ReleaseActionIntent,
		ctx: CdContext,
		authority: Digest,
	) {
		const { request, subject, operationId, requestDigest } = command;
		if (
			(request.verb !== "execute" && request.verb !== "recover") ||
			request.app !== app ||
			request.subjectId !== subject.subjectId ||
			request.params.planDigest !== subject.planDigest ||
			ctx.tenant !== tenant ||
			subject.tenant !== tenant ||
			subject.app !== app ||
			ctx.principal.kind !== "user" ||
			ctx.principal.delegatedBy ||
			!parseDigest(authority)
		)
			return;
		return {
			authority,
			actor: digestOf(ctx.principal),
			generation: subject.generation,
			operationId,
			requestDigest,
			requestRef: digestOf([tenant, request.idempotencyKey]),
			subject: digestOf(subject),
			request: {
				...request,
				reason: "Continue reviewed release",
				idempotencyKey: `follow-${operationId.slice(7)}`,
			},
		};
	}
	async function record(
		command: ReleaseActionIntent,
		ctx: CdContext,
		authority: Digest,
		pending: boolean,
	) {
		const data = schedule(command, ctx, authority);
		if (!data) throw new Error("Unscoped release observation");
		const last = await head();
		if (last && isJsonObject(last.data)) {
			if (last.type === running || last.data.admission)
				throw new Error("Active release submission");
			if (
				last.type === scheduled &&
				Number(last.data.generation) > command.subject.generation
			)
				return;
			if (
				!pending &&
				last.type === scheduled &&
				last.data.operationId === command.operationId
			)
				await stop(last.seq, last.data, ctx.principal, "settled");
		}
		if (
			pending &&
			!(await append(
				last?.seq ?? 0,
				ctx.principal,
				scheduled,
				toJsonValue(data),
			))
		)
			throw new Error("Concurrent release observation");
	}
	async function submit(
		command: ReleaseActionIntent,
		ctx: CdContext,
		authority: Digest,
	): Promise<Outcome<readonly Digest[]>> {
		const { subject, operationId } = command;
		const admit = ports.controller.admit;
		if (!admit)
			return refuse(
				"UNAVAILABLE",
				"Missing controller admission",
				"Use a reviewed release controller",
			);
		const submitted = schedule(command, ctx, authority);
		if (!submitted || ctx.signal?.aborted)
			return refuse(
				"REVOKED",
				"Unscoped release submission",
				"Renew the original grant",
			);
		if (subject.state !== "ready" || subject.expiresAt <= ctx.now())
			return refuse(
				"STALE_PLAN",
				"Release plan unavailable",
				"Review a current plan",
			);
		const last = await head();
		if (last) {
			const d = last.data;
			if (last.type !== stopped || !isJsonObject(d)) return conflict();
			if (d.generation === subject.generation && d.reason === "UNKNOWN_OUTCOME")
				return refuse(
					"UNKNOWN_OUTCOME",
					"Unresolved release operation",
					"Reconcile provider evidence",
				);
			const renewed =
				d.reason === "REVOKED" &&
				d.planDigest === subject.planDigest &&
				d.operationId === operationId;
			if (Number(d.generation) >= subject.generation && !renewed)
				return conflict();
		}
		const result = await admit(command, ctx).catch(() =>
			refuse(
				"UNAVAILABLE",
				"Release admission unavailable",
				"Check current grant and reviewed plan",
			),
		);
		if (!result.ok) return result;
		const refs = result.value;
		if (
			refs.length < 3 ||
			refs.length > 64 ||
			refs[0] !== subject.planDigest ||
			refs[1] !== operationId ||
			new Set(refs.slice(1, -1)).size !== refs.length - 2 ||
			refs.some((ref) => !parseDigest(ref))
		)
			return refuse(
				"INSUFFICIENT_EVIDENCE",
				"Controller returned an invalid operation receipt",
				"Review the operation bindings",
			);
		if (ctx.signal?.aborted || subject.expiresAt <= ctx.now())
			return conflict();
		const data = toJsonValue({
			...submitted,
			admission: digestOf(refs),
			planDigest: subject.planDigest,
			expiresAt: subject.expiresAt,
		});
		return (await append(last?.seq ?? 0, ctx.principal, scheduled, data))
			? result
			: conflict();
	}
	async function decided(d: JsonObject) {
		if (!isText(d.requestRef) || !parseDigest(d.requestRef)) return false;
		const key = `cd-release-command-${d.requestRef}`;
		let claimed = false;
		for await (const event of store.read(key)) {
			if (event.tenant !== tenant || event.streamId !== key || event.v !== 1)
				return false;
			if (
				!claimed &&
				event.seq === 1 &&
				event.type === "release.CommandClaimed" &&
				isJsonObject(event.data) &&
				event.data.operationId === d.operationId &&
				event.data.requestDigest === d.requestDigest
			) {
				claimed = true;
				continue;
			}
			return claimed && !!acceptedReceipt(event, d, app);
		}
		return false;
	}
	async function tick(service: CdContext) {
		if (service.tenant !== tenant || service.signal?.aborted) return;
		const last = await head();
		if (!last || last.type === stopped) return;
		const d = last.data;
		if (!isJsonObject(d)) throw new Error("Invalid release observation");
		if (last.type === running) {
			if (Number(d.until) <= service.now())
				await stop(last.seq, d, service.principal, "UNKNOWN_OUTCOME");
			return;
		}
		if (!(await decided(d))) {
			if (d.admission && Number(d.expiresAt) <= service.now())
				await stop(last.seq, d, service.principal, "STALE_PLAN");
			return;
		}
		await lease(stream, async () => {
			if ((await head())?.seq !== last.seq) return;

			const authority = isText(d.authority) && parseDigest(d.authority);
			const operationId = isText(d.operationId) && parseDigest(d.operationId);
			const requestDigest =
				isText(d.requestDigest) && parseDigest(d.requestDigest);
			const request = parseReleaseActionRequest(d.request ?? null);
			if (
				!authority ||
				!operationId ||
				!requestDigest ||
				!request ||
				request.app !== app ||
				(request.verb !== "execute" && request.verb !== "recover")
			)
				throw new Error("Invalid release observation");
			const signal = AbortSignal.any([
				...(service.signal ? [service.signal] : []),
				AbortSignal.timeout(90000),
			]);
			const principal = await restore(authority, signal).catch(() => undefined);
			if (signal.aborted) return;
			if (
				principal?.kind !== "user" ||
				principal.delegatedBy ||
				digestOf(principal) !== d.actor
			)
				return stop(last.seq, d, service.principal, "REVOKED");
			const ctx = { ...service, principal, signal };
			const role = await ports
				.role(principal, request, ctx)
				.catch(() => undefined);
			if (
				role !== (request.verb === "execute" ? "executor" : "incident-operator")
			)
				return stop(last.seq, d, service.principal, "REVOKED");
			const subject = await ports.current(request, ctx).catch(() => undefined);
			if (signal.aborted) return;
			if (
				subject?.state !== "ready" ||
				subject.tenant !== tenant ||
				subject.app !== app ||
				subject.subjectId !== request.subjectId ||
				subject.planDigest !== request.params.planDigest ||
				subject.expiresAt <= ctx.now() ||
				digestOf(subject) !== d.subject
			)
				return stop(last.seq, d, service.principal, "STALE_PLAN");
			const decision = await ports
				.authorize(request, subject, ctx)
				.catch(() => undefined);
			if (signal.aborted) return;
			if (!decision?.allowed || decision.reason !== "AUTHORIZED")
				return stop(last.seq, d, service.principal, "REVOKED");
			if (subject.expiresAt <= ctx.now())
				return stop(last.seq, d, service.principal, "STALE_PLAN");
			if (
				!(await append(
					last.seq,
					service.principal,
					running,
					toJsonValue({ ...identity(d), until: ctx.now() + leaseMs }),
				))
			)
				return;
			if (signal.aborted || subject.expiresAt <= ctx.now())
				return stop(last.seq + 1, d, service.principal, "STALE_PLAN");
			const result = await ports.controller
				.dispatch({ request, subject, operationId, requestDigest }, ctx)
				.catch(() => undefined);
			if (result?.ok && result.pending) {
				await append(last.seq + 1, service.principal, scheduled, d);
				return;
			}
			const code = result?.ok ? "settled" : result?.reasons[0]?.code;
			const reason =
				code === "settled" ||
				code === "REVOKED" ||
				code === "STALE_PLAN" ||
				code === "APPROVAL_REQUIRED" ||
				code === "INSUFFICIENT_EVIDENCE"
					? code
					: "UNKNOWN_OUTCOME";
			await stop(last.seq + 1, d, service.principal, reason);
		});
	}
	return { record, submit, tick };
}
