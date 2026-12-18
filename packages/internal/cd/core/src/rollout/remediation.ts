import {
	type DurableEventStore,
	type PrincipalRef,
	parseFenceToken,
} from "@hobo/core";
import {
	PromotionState,
	ReconcileStatus,
	SetOrigin,
} from "../_generated/cd_pb.js";
import type {
	CampId,
	CdContext,
	DesiredStateReader,
	PromotionService,
	ReconcilerLease,
} from "../ports.js";
import { rollbackIdFor } from "../promotion/ids.js";
import {
	canonicalJson,
	isJsonObject,
	isNumber,
	isText,
	sha256Hex,
} from "../promotion/journal.js";
import { createSupervisedReversal } from "./advisor.js";

type Reversal = Parameters<typeof createSupervisedReversal>;
type Proposal = Parameters<Reversal[2]>[0];
type Approval = Parameters<Parameters<Reversal[2]>[2]>[0];
type Binding = Readonly<{
	tenant: string;
	agent: string;
	owner: string;
	campId: CampId;
	environment: string;
	incident: string;
	onCall: string;
	verifyMs: number;
}>;
type Observation = Readonly<{
	tenant: string;
	campId: CampId;
	setId: string;
	freightId: string;
	observer: string;
	observedAtMs: number;
	healthy: boolean;
}>;
type Ports = {
	enabled(): boolean;
	inspect(ctx: CdContext): boolean;
	advise: Reversal[0];
	authorizeAndLease: Reversal[2];
	current(
		proposal: Proposal,
		approval: Approval,
		ctx: CdContext,
	):
		| { lease: ReconcilerLease; reviewer: PrincipalRef; executor: PrincipalRef }
		| undefined;
	promotions: Pick<PromotionService, "rollback">;
	desired: Pick<DesiredStateReader, "current" | "get" | "status">;
	probe(campId: CampId, ctx: CdContext): Promise<Observation | undefined>;
	journal: Pick<DurableEventStore, "commit" | "read">;
};
type State = "reserved" | "accepted" | "verified" | "escalated";
type Entry = Readonly<{
	state: State;
	atMs: number;
	evidence: string;
	approval: string;
	epoch: string;
	fenceFloor: string;
	executor: string;
	verification: string | null;
	source: string;
	freight: string;
	until: number;
	gate: string;
}>;

function hash<T>(value: T) {
	return sha256Hex(canonicalJson(value));
}
function digest<T>(value: T): value is T & string {
	return isText(value) && /^[a-f0-9]{64}$/.test(value);
}
function canonicalFence<T>(value: T): value is T & string {
	return isText(value) && /^[1-9][0-9]*$/.test(value);
}
function coversFence(token: string, floor: string) {
	return (
		canonicalFence(token) &&
		(token.length > floor.length ||
			(token.length === floor.length && token >= floor))
	);
}
function positive<T>(value: T): value is T & number {
	return isNumber(value) && Number.isSafeInteger(value) && value > 0;
}

export function createSupervisedRemediation(binding: Binding, ports: Ports) {
	const {
		tenant,
		agent,
		owner,
		campId,
		environment,
		incident,
		onCall,
		verifyMs,
	} = binding;
	if (
		!tenant ||
		!agent ||
		!owner ||
		owner === agent ||
		!environment ||
		!campId ||
		!digest(incident) ||
		!onCall ||
		!positive(verifyMs)
	)
		throw new RangeError("Invalid remediation scope");
	const key = hash([tenant, campId, incident]);
	const streamId = `cd.remediation/${key}`;
	const scope = hash([key, environment, agent, owner]);
	function allowed(ctx: CdContext) {
		return (
			ctx.tenant === tenant &&
			ctx.principal.kind === "agent" &&
			ctx.principal.id === agent &&
			!ctx.principal.delegatedBy &&
			!ctx.signal?.aborted &&
			ports.inspect(ctx) === true
		);
	}
	async function timeline(ctx: CdContext) {
		if (!allowed(ctx)) throw new RangeError("Remediation denied");
		const result: Entry[] = [];
		for await (const row of ports.journal.read(streamId)) {
			if (
				row.tenant !== tenant ||
				row.actor.kind !== "agent" ||
				row.actor.id !== agent ||
				row.actor.delegatedBy !== undefined ||
				row.streamId !== streamId ||
				row.seq !== result.length + 1 ||
				row.v !== 2 ||
				row.type !== "cd.RemediationRecorded" ||
				row.meta?.scope !== scope ||
				!isJsonObject(row.data)
			)
				throw new RangeError("Remediation stream denied");
			const {
				state,
				atMs,
				evidence,
				approval,
				epoch,
				fenceFloor,
				executor,
				verification,
				source,
				freight,
				until,
				gate,
			} = row.data;
			const last = result.at(-1);
			if (
				!positive(atMs) ||
				!positive(until) ||
				((state === "reserved" || state === "accepted") && until <= atMs) ||
				!digest(evidence) ||
				!digest(approval) ||
				!digest(epoch) ||
				!canonicalFence(fenceFloor) ||
				!digest(executor) ||
				(verification !== null && !digest(verification)) ||
				(state === "verified") !== (verification !== null) ||
				!digest(source) ||
				!digest(freight) ||
				!digest(gate) ||
				(state !== "reserved" &&
					state !== "accepted" &&
					state !== "verified" &&
					state !== "escalated") ||
				(!last
					? state !== "reserved"
					: (last.state !== "reserved" && last.state !== "accepted") ||
						(state !== "escalated" &&
							state !==
								(last.state === "reserved" ? "accepted" : "verified")) ||
						(state !== "escalated" && atMs >= last.until) ||
						(state !== "accepted" &&
							(last.gate !== gate || last.until !== until)) ||
						last.atMs > atMs ||
						last.evidence !== evidence ||
						last.approval !== approval ||
						last.epoch !== epoch ||
						last.fenceFloor !== fenceFloor ||
						last.executor !== executor ||
						last.source !== source ||
						last.freight !== freight)
			)
				throw new RangeError("Invalid remediation history");
			result.push(
				Object.freeze({
					state,
					atMs,
					evidence,
					approval,
					epoch,
					fenceFloor,
					executor,
					verification,
					source,
					freight,
					until,
					gate,
				}),
			);
		}
		if (!allowed(ctx)) throw new RangeError("Remediation denied");
		return result;
	}
	async function record(entry: Entry, expectedSeq: number, ctx: CdContext) {
		const effects =
			entry.state === "escalated"
				? [
						{
							kind: "outbox" as const,
							destination: onCall,
							idempotencyKey: key,
							payload: { incident, key, evidence: entry.evidence },
						},
					]
				: [];
		const result = await ports.journal.commit({
			streamId,
			append: { tenant, actor: ctx.principal, expectedSeq },
			events: [
				{ type: "cd.RemediationRecorded", v: 2, data: entry, meta: { scope } },
			],
			effects,
		});
		if (
			result.appended.length !== 1 ||
			result.appended[0]?.seq !== expectedSeq + 1 ||
			result.effects.length !== effects.length
		)
			throw new RangeError("Remediation journal uncertain");
	}
	async function escalate(last: Entry, ctx: CdContext) {
		const atMs = ctx.now();
		if (!positive(atMs) || atMs < last.atMs)
			throw new RangeError("Invalid remediation clock");
		try {
			await record(
				{ ...last, state: "escalated", atMs },
				last.state === "reserved" ? 1 : 2,
				ctx,
			);
		} catch (error) {
			const current = (await timeline(ctx)).at(-1);
			if (current?.state === "escalated" || current?.state === "verified")
				return current.state;
			throw error;
		}
		return "escalated" as const;
	}
	async function attempt(evidence: string, ctx: CdContext) {
		if (ports.enabled() !== true || !allowed(ctx) || !digest(evidence))
			return "held";
		const prior = (await timeline(ctx)).at(-1);
		if (prior) return prior.evidence === evidence ? prior.state : "held";
		let pending: Entry | undefined;
		let approved: { proposal: Proposal; approval: Approval } | undefined;
		const reverse = createSupervisedReversal(
			ports.advise,
			{
				rollback: async (request, command) => {
					if (!approved || pending)
						throw new RangeError("Missing remediation approval");
					const { proposal, approval } = approved;
					const old = await ports.desired.get(proposal.predecessor);
					if (
						!old ||
						old.tenant !== tenant ||
						old.campId !== campId ||
						old.environment !== environment ||
						old.setId !== proposal.predecessor ||
						!/^sha256:[a-f0-9]{64}$/.test(old.freightId)
					)
						throw new RangeError("Invalid rollback subject");
					const freight = hash(old.freightId);
					function live() {
						const authority = ports.current(proposal, approval, command);
						if (!authority)
							throw new RangeError("Remediation authority unavailable");
						const { lease, reviewer, executor } = authority;
						if (
							reviewer.kind !== "user" ||
							reviewer.delegatedBy ||
							reviewer.id !== approval.approvedBy ||
							executor.kind !== "service" ||
							executor.delegatedBy ||
							!executor.id ||
							[agent, owner, reviewer.id].includes(executor.id)
						)
							throw new RangeError("Invalid remediation actors");
						const now = command.now();
						if (
							!lease ||
							lease.campId !== campId ||
							!lease.holderId ||
							parseFenceToken(lease.fence) !== lease.fence ||
							lease.fence <= 0n ||
							!positive(lease.expiresAtMs) ||
							!positive(now) ||
							now >=
								Math.min(
									lease.expiresAtMs,
									approval.expiresAtMs,
									proposal.expiresAtMs,
								) ||
							!allowed(command) ||
							ports.enabled() !== true
						)
							throw new RangeError("Remediation fenced");
						return {
							executor: Object.freeze({ ...executor }),
							fenceFloor: lease.fence.toString(10),
							epoch: hash([
								executor.id,
								lease.holderId,
								lease.fence.toString(),
							]),
							now,
							until: Math.min(
								lease.expiresAtMs,
								approval.expiresAtMs,
								proposal.expiresAtMs,
							),
						};
					}
					const first = live();
					const reserved: Entry = {
						state: "reserved",
						evidence,
						atMs: first.now,
						approval: hash(approval.approvedBy),
						epoch: first.epoch,
						fenceFloor: first.fenceFloor,
						executor: hash(first.executor.id),
						verification: null,
						source: hash(proposal.current),
						freight,
						until: first.until,
						gate: hash(proposal.policyDigest),
					};
					await record(reserved, 0, command);
					pending = reserved;
					if (
						canonicalJson((await timeline(command)).at(-1)) !==
						canonicalJson(reserved)
					)
						throw new RangeError("Missing remediation reservation");
					const advice = await ports.advise(command);
					const start = live();
					if (
						advice.action !== "reverse" ||
						advice.evidence !== evidence ||
						start.epoch !== first.epoch ||
						start.now < first.now ||
						start.now >= first.until
					)
						throw new RangeError("Remediation changed");
					const outcome = await ports.promotions.rollback(request, {
						...command,
						principal: start.executor,
					});
					const end = live();
					if (
						!outcome.ok ||
						end.epoch !== first.epoch ||
						end.now < start.now ||
						end.now >= first.until ||
						!positive(end.now + verifyMs)
					)
						throw new RangeError("Uncertain reversal");
					const result = outcome.value;
					if (
						result.promotionId !== rollbackIdFor(tenant, evidence) ||
						result.idempotencyKey !== evidence ||
						result.state !== PromotionState.ROLLED_BACK ||
						!result.gateDecisionId ||
						result.targetCampIds.length !== 1 ||
						result.targetCampIds[0] !== campId ||
						hash(result.freightId) !== freight
					)
						throw new RangeError("Mismatched reversal");
					const accepted: Entry = {
						...reserved,
						state: "accepted",
						atMs: end.now,
						until: end.now + verifyMs,
						gate: hash(result.gateDecisionId),
					};
					await record(accepted, 1, command);
					pending = accepted;
					return outcome;
				},
			},
			async (proposal, command, apply) => {
				if (
					proposal.campId !== campId ||
					proposal.tenant !== tenant ||
					proposal.environment !== environment ||
					proposal.current === proposal.predecessor
				)
					return;
				return ports.authorizeAndLease(
					Object.freeze(proposal),
					command,
					async (approval) => {
						if (
							approved ||
							approval.approvedBy === owner ||
							approval.approvedBy === agent ||
							approval.expiresAtMs > proposal.expiresAtMs
						)
							throw new RangeError("Invalid independent reviewer");
						approved = { proposal, approval: Object.freeze({ ...approval }) };
						return apply(approved.approval);
					},
				);
			},
		);
		try {
			await reverse(evidence, ctx);
		} catch {
			const last = (await timeline(ctx)).at(-1);
			if (pending && last?.state === "reserved" && last.evidence === evidence)
				return escalate(last, ctx);
			return last?.evidence === evidence ? last.state : "held";
		}
		return (await timeline(ctx)).at(-1)?.state ?? "held";
	}
	async function verify(ctx: CdContext) {
		const last = (await timeline(ctx)).at(-1);
		if (!last || last.state === "verified" || last.state === "escalated")
			return last?.state ?? "held";
		if (ctx.now() >= last.until) return escalate(last, ctx);
		if (last.state === "reserved") return "reserved";
		try {
			const [status, app] = await Promise.all([
				ports.desired.status(campId),
				ports.probe(campId, ctx),
			]);
			const set = await ports.desired.current(campId);
			const now = ctx.now();
			if (
				!positive(now) ||
				now < last.atMs ||
				now >= last.until ||
				!allowed(ctx)
			)
				throw new RangeError("Verification expired");
			if (!set || !app || !status) return "accepted";
			const observed = Date.parse(status.observedAt);
			if (
				set.tenant !== tenant ||
				set.environment !== environment ||
				set.campId !== campId ||
				set.origin !== SetOrigin.ROLLBACK ||
				hash(set.predecessorSetId) !== last.source ||
				hash(set.gateDecisionId) !== last.gate ||
				hash(set.freightId) !== last.freight
			)
				throw new RangeError("Target changed");
			if (
				status.campId !== campId ||
				status.setId !== set.setId ||
				!coversFence(status.fenceToken, last.fenceFloor) ||
				status.status !== ReconcileStatus.CONVERGED ||
				app.tenant !== tenant ||
				app.campId !== campId ||
				app.setId !== set.setId ||
				app.freightId !== set.freightId ||
				!app.observer ||
				app.observer === agent ||
				app.observer === owner ||
				hash(app.observer) === last.approval ||
				hash(app.observer) === last.executor ||
				app.healthy !== true ||
				![observed, app.observedAtMs].every(
					(at) =>
						positive(at) && at > last.atMs && at <= now && now - at < 60000,
				)
			)
				return "accepted";
			const verification = hash([
				set.setId,
				status.fenceToken,
				observed,
				app.observer,
				app.observedAtMs,
				app.freightId,
			]);
			await record(
				{ ...last, state: "verified", atMs: now, verification },
				2,
				ctx,
			);
			return "verified";
		} catch {
			const latest = (await timeline(ctx)).at(-1);
			if (latest?.state === "accepted") return escalate(latest, ctx);
			return latest?.state ?? "held";
		}
	}
	return { attempt, verify, timeline };
}
