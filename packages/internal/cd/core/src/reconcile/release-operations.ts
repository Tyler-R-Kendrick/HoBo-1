import type { DurableEventStore } from "@hobo/core";
import {
	containsProviderCredential,
	EMBEDDED_ACCESS_CREDENTIAL,
} from "@hobo/secrets-locators/credential-patterns";
import { parseDigest, sha256Digest } from "../artifacts/digest.js";
import { canonicalJson } from "../freight/canonical.js";
import { isJsonObject, isJsonString, stringAt } from "../freight/json.js";
import { refuse } from "../freight/reasons.js";
import type { CdContext, Digest, Outcome, ReconcilerLease } from "../ports.js";
import type { ReviewedPlan } from "../promotion/release-plan.js";

export type OperationRequest = Readonly<{
	plan: Pick<
		ReviewedPlan,
		"tenant" | "planDigest" | "generation" | "expiresAt"
	>;
	targetId: Digest;
	stepId: string;
	action: string;
	requestDigest: Digest;
	idempotencyKey: string;
}>;

export type OperationRef = Readonly<{
	operationId: Digest;
	requestDigest: Digest;
	fence: bigint;
}>;
export type OperationEvidence =
	| Readonly<{
			status: "accepted" | "absent";
			evidenceDigest: Digest;
	  }>
	| Readonly<{ status: "unknown" }>;
export interface OperationProvider {
	readonly idempotent: boolean;
	observe(ref: OperationRef, ctx: CdContext): Promise<OperationEvidence>;
	send(ref: OperationRef, ctx: CdContext): Promise<Digest>;
}
export type OperationDecision = "execute" | "retry" | "resolve-uncertain";
export interface OperationAuthority {
	readonly tenant: string;
	authorize(
		request: OperationRequest,
		decision: OperationDecision,
		ctx: CdContext,
		evidence?: OperationEvidence,
	): Promise<boolean>;
	holds(
		lease: ReconcilerLease,
		request: OperationRequest,
		ctx: CdContext,
	): Promise<boolean>;
}

const hash = (text: string) => sha256Digest(new TextEncoder().encode(text));
export function releaseOperationId(
	request: Pick<OperationRequest, "plan" | "stepId" | "action" | "targetId">,
) {
	const { plan, targetId, stepId, action } = request;
	return hash(
		"hobo.operation.v1\n" +
			canonicalJson([
				plan.tenant,
				plan.planDigest,
				targetId,
				stepId,
				action,
				plan.generation,
			]),
	);
}

const facts = Object.freeze({
	bound: "release.OperationKeyBound",
	running: "release.OperationIntent",
	uncertain: "release.OperationUncertain",
	accepted: "release.OperationAccepted",
	cancelled: "release.OperationCancelled",
});
export type OperationStatus =
	| "running"
	| "uncertain"
	| "accepted"
	| "cancelled";
export type OperationState = OperationRef &
	Readonly<{
		status: OperationStatus;
		seq: number;
		evidenceDigest?: Digest;
	}>;

const conflict = () =>
	refuse(
		"CONFLICT",
		"Operation or request binding changed",
		"Read the current operation and compare the reviewed request",
	);
const blocked = () =>
	refuse(
		"REVOKED",
		"Operation authority is no longer current",
		"Refresh the plan, authority and controller lease",
	);
const unavailable = () =>
	refuse(
		"UNKNOWN_OUTCOME",
		"No durable operation result is available",
		"Reconcile the immutable provider revision before resuming",
	);
const terminal = (s: OperationState) =>
	s.status === "accepted" || s.status === "cancelled";

export function createReleaseOperations(
	store: Pick<DurableEventStore, "read" | "append">,
	authority: OperationAuthority,
) {
	const tenant = authority.tenant;
	const stream = (id: Digest) => "cd-operation-" + id;
	async function history(operationId: Digest) {
		let state: OperationState | undefined;
		for await (const event of store.read(stream(operationId))) {
			const { data, seq, type } = event;
			if (!isJsonObject(data)) throw new Error("Invalid operation event");
			const fence = stringAt(data, "fence");
			const body = parseDigest(stringAt(data, "requestDigest") ?? "");
			const proof = stringAt(data, "evidenceDigest");
			const evidenceDigest = proof ? parseDigest(proof) : undefined;
			const status =
				type === facts.running
					? "running"
					: type === facts.uncertain
						? "uncertain"
						: type === facts.accepted
							? "accepted"
							: type === facts.cancelled
								? "cancelled"
								: undefined;
			if (
				event.tenant !== tenant ||
				event.v !== 1 ||
				seq !== (state?.seq ?? 0) + 1 ||
				data.operationId !== operationId ||
				!status ||
				!body ||
				!fence ||
				!/^[1-9][0-9]{0,38}$/u.test(fence) ||
				(state &&
					(terminal(state) ||
						state.requestDigest !== body ||
						BigInt(fence) < state.fence)) ||
				(!state && status !== "running") ||
				((status === "accepted" ||
					status === "cancelled" ||
					(status === "running" && seq > 1)) &&
					!evidenceDigest)
			)
				throw new Error("Invalid operation history");
			state = {
				operationId,
				requestDigest: body,
				seq,
				status,
				fence: BigInt(fence),
			};
			if (evidenceDigest) state = { ...state, evidenceDigest };
		}
		return state;
	}
	async function perform(
		request: OperationRequest,
		lease: ReconcilerLease,
		provider: OperationProvider,
		ctx: CdContext,
		decision: OperationDecision = "execute",
		resolution?: OperationEvidence,
	): Promise<Outcome<OperationState>> {
		const { plan, targetId, stepId, action, requestDigest, idempotencyKey } =
			request;
		if (
			plan.tenant !== tenant ||
			ctx.tenant !== tenant ||
			!tenant ||
			lease.fence <= 0n ||
			!parseDigest(plan.planDigest) ||
			!parseDigest(targetId) ||
			!parseDigest(requestDigest) ||
			[stepId, action].some(
				(s) =>
					!isJsonString(s) ||
					containsProviderCredential(s) ||
					EMBEDDED_ACCESS_CREDENTIAL.test(s),
			) ||
			!Number.isSafeInteger(plan.generation) ||
			plan.generation < 0 ||
			!Number.isSafeInteger(plan.expiresAt) ||
			![stepId, action, idempotencyKey].every(
				(s) => isJsonString(s) && /^[!-~]{1,128}$/u.test(s),
			) ||
			(decision === "resolve-uncertain") !== (resolution !== undefined) ||
			(resolution &&
				(resolution.status === "unknown" ||
					!parseDigest(resolution.evidenceDigest)))
		)
			return blocked();
		const operationId = releaseOperationId(request);
		const keyStream =
			"cd-operation-key-" + hash(canonicalJson([tenant, idempotencyKey]));
		const ref: OperationRef = {
			operationId,
			requestDigest,
			fence: lease.fence,
		};
		const valid = async () =>
			(await authority.authorize(request, decision, ctx, resolution)) &&
			(await authority.holds(lease, request, ctx)) &&
			!ctx.signal?.aborted &&
			ctx.now() < lease.expiresAtMs &&
			(decision === "resolve-uncertain" || ctx.now() < plan.expiresAt);
		const options = (expectedSeq: number) => ({
			expectedSeq,
			actor: ctx.principal,
			tenant,
			fenceToken: lease.fence,
		});
		async function bound() {
			let found = false;
			for await (const event of store.read(keyStream)) {
				if (
					event.tenant !== tenant ||
					event.v !== 1 ||
					event.seq !== 1 ||
					event.type !== facts.bound ||
					!isJsonObject(event.data) ||
					stringAt(event.data, "operationId") !== operationId ||
					stringAt(event.data, "requestDigest") !== requestDigest
				)
					return false;
				found = true;
			}
			return found ? true : undefined;
		}
		async function record(
			seq: number,
			status: OperationStatus,
			evidenceDigest?: Digest,
		) {
			if (!(await valid())) return false;
			const fact = {
				planDigest: plan.planDigest,
				targetId,
				stepId,
				action,
				approvedGeneration: plan.generation,
				operationId,
				requestDigest,
				fence: lease.fence.toString(),
			};
			const data = evidenceDigest ? { ...fact, evidenceDigest } : fact;
			try {
				const written = await store.append(
					stream(operationId),
					[{ type: facts[status], data }],
					options(seq),
				);
				return written.appended.length === 1;
			} catch {
				if ((await history(operationId))?.seq === seq)
					throw new Error("Operation unavailable");
				return false;
			}
		}
		const result = async (): Promise<Outcome<OperationState>> => {
			const value = await history(operationId);
			if (!value) return unavailable();
			if (value.requestDigest !== requestDigest) return conflict();
			if (value.fence > lease.fence || !(await valid())) return blocked();
			return { ok: true, value };
		};
		try {
			if (!(await valid())) return blocked();
			const binding = await bound();
			if (binding === false) return conflict();
			if (binding === undefined) {
				if (decision !== "execute") return conflict();
				try {
					await store.append(
						keyStream,
						[{ type: facts.bound, data: { operationId, requestDigest } }],
						options(0),
					);
				} catch {
					if ((await bound()) === undefined) return unavailable();
				}
				if (!(await bound())) return conflict();
			}
			const previous = await history(operationId);
			let absence: Digest | undefined;
			if (previous) {
				if (previous.requestDigest !== requestDigest) return conflict();
				if (previous.fence > lease.fence) return blocked();
				if (terminal(previous)) return result();
				let observed: OperationEvidence = { status: "unknown" };
				if (resolution) {
					if (previous.status !== "uncertain") return conflict();
					observed = resolution;
				} else {
					try {
						observed = await provider.observe(ref, ctx);
					} catch {
						observed = { status: "unknown" };
					}
				}
				if (
					observed.status !== "unknown" &&
					!parseDigest(observed.evidenceDigest)
				)
					return unavailable();
				if (
					observed.status === "accepted" ||
					(resolution && observed.status === "absent")
				) {
					await record(
						previous.seq,
						observed.status === "accepted" ? "accepted" : "cancelled",
						observed.evidenceDigest,
					);
					return result();
				}
				if (
					observed.status !== "absent" ||
					!provider.idempotent ||
					decision !== "retry"
				) {
					if (
						previous.status === "running" &&
						previous.fence === lease.fence &&
						decision === "execute"
					)
						return result();
					if (previous.status !== "uncertain" || previous.fence < lease.fence)
						await record(previous.seq, "uncertain");
					return result();
				}
				absence = observed.evidenceDigest;
			} else if (decision !== "execute") return conflict();
			const seq = previous?.seq ?? 0;
			if (!(await record(seq, "running", absence))) return result();
			if (!(await valid())) return blocked();
			const intent = await history(operationId);
			if (
				intent?.seq !== seq + 1 ||
				intent.fence !== lease.fence ||
				intent.status !== "running"
			)
				return result();
			let receipt: Digest | undefined;
			try {
				receipt = parseDigest(await provider.send(ref, ctx));
			} catch {
				receipt = undefined;
			}
			if (!(await valid())) return blocked();
			const latest = await history(operationId);
			if (!latest || terminal(latest) || latest.fence !== lease.fence)
				return result();
			if (receipt) await record(latest.seq, "accepted", receipt);
			else if (latest.status !== "uncertain")
				await record(latest.seq, "uncertain");
			return result();
		} catch {
			return unavailable();
		}
	}
	async function read(
		operationId: Digest,
		ctx: CdContext,
	): Promise<Outcome<OperationState>> {
		if (ctx.tenant !== tenant || !parseDigest(operationId)) return blocked();
		try {
			const value = await history(operationId);
			return value ? { ok: true, value } : unavailable();
		} catch {
			return unavailable();
		}
	}
	return { perform, read };
}
