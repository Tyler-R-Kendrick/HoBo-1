import { create, toBinary } from "@bufbuild/protobuf";
import {
	type EventInput,
	type EventPosition,
	EventStoreError,
	type JsonObject,
	type PolicyDecision,
	type PrincipalRef,
} from "@hobo/core";
import {
	type FleetRecord,
	type MemberRecord,
	MemberRecordSchema,
	MemberState,
	type SignedEnvelope,
} from "../_generated/fleet_pb.js";
import { MEMBER_RECORD_CONTEXT } from "../contexts.js";
import type { FleetEventType } from "../events.js";
import { logNameOf, refuse } from "../fleets/support.js";
import { decideGoverned } from "../governed.js";
import { type FleetId, parseFleetId, parseMemberId } from "../ids.js";
import { signEnvelope } from "../keys/index.js";
import type {
	AuthorityDeps,
	AuthorityParts,
	Outcome,
	VerifiedToken,
} from "../ports.js";
import { applyEvent, emptyIndex, type MembershipIndex } from "./journal.js";

const MAX_ATTEMPTS = 8;
const RECORD_TTL_MS = 30 * 60 * 1_000;
const AUTHORITY_ACTOR: PrincipalRef = {
	kind: "service",
	id: "hobo-fleet-authority",
};

/** domain-view: who a governed decision is about (the subject of a PolicyRequest, before the tenant is added). */
export type PolicyActor = Readonly<{
	identity: string;
	tags: readonly string[];
}>;
export type Person = Extract<VerifiedToken, { kind: "person" }>;
export type Device = Extract<VerifiedToken, { kind: "member" }>;

export type Ctx = Readonly<{
	deps: AuthorityDeps;
	parts: AuthorityParts;
	index: MembershipIndex;
	catchUp(): Promise<MembershipIndex>;
	append(
		stream: string,
		expectedSeq: number,
		events: readonly EventInput<JsonObject>[],
		actor: PrincipalRef,
	): Promise<"appended" | "conflict">;
	nowIso(): string;
	signRecord(record: MemberRecord): Promise<SignedEnvelope>;
	publish(record: MemberRecord): Promise<void>;
	logEvents(events: readonly EventInput<JsonObject>[], id: string): void;
	governed(
		subject: PolicyActor,
		action: string,
		resource: Readonly<{ kind: string; id: string; fleet: string }>,
	): Promise<Outcome<PolicyDecision>>;
	fleet(id: string): Promise<Outcome<FleetRecord>>;
}>;

export function createCtx(deps: AuthorityDeps, parts: AuthorityParts): Ctx {
	const index = emptyIndex();
	let position: EventPosition | undefined;
	let catching: Promise<MembershipIndex> | undefined;

	const catchUpOnce = async (): Promise<MembershipIndex> => {
		const options = position === undefined ? {} : { after: position };
		for await (const positioned of deps.store.readAll(options)) {
			applyEvent(index, positioned.event);
			position = positioned.position;
		}
		return index;
	};

	const ctx: Ctx = {
		deps,
		parts,
		index,
		catchUp() {
			const run = (catching ?? Promise.resolve(index)).then(catchUpOnce);
			catching = run.catch(() => index);
			return run;
		},
		async append(stream, expectedSeq, events, actor) {
			try {
				await deps.store.append(stream, [...events], {
					expectedSeq,
					actor,
					tenant: deps.tenant,
				});
				return "appended";
			} catch (error) {
				if (
					error instanceof EventStoreError &&
					error.code === "OPTIMISTIC_SEQUENCE_CONFLICT"
				)
					return "conflict";
				throw error;
			}
		},
		nowIso() {
			return new Date(deps.now()).toISOString();
		},
		async signRecord(record) {
			const at = deps.now();
			const signed = create(MemberRecordSchema, {
				...record,
				authorityIncarnation: deps.incarnation,
				issuedAt: new Date(at).toISOString(),
				notAfter: new Date(at + RECORD_TTL_MS).toISOString(),
			});
			return signEnvelope(
				deps.recordSigner,
				MEMBER_RECORD_CONTEXT,
				toBinary(MemberRecordSchema, signed),
			);
		},
		async publish(record) {
			try {
				await deps.bus.publisher.putMember(
					await ctx.signRecord(record),
					parseMemberId(record.memberId),
				);
			} catch {}
		},
		logEvents(events, id) {
			for (const event of events) {
				const name = logNameOf(event.type);
				if (name !== undefined)
					deps.log(name, { subject: id, tenant: deps.tenant });
			}
		},
		async governed(subject, action, resource) {
			return decideGoverned(deps, {
				subject: {
					identity: subject.identity,
					tenantId: deps.tenant,
					tags: subject.tags,
				},
				action,
				resource: {
					kind: resource.kind,
					id: resource.id,
					tenantId: deps.tenant,
					attributes: { fleet: resource.fleet },
				},
			});
		},
		async fleet(id) {
			let fleetId: FleetId;
			try {
				fleetId = parseFleetId(id);
			} catch {
				return refuse("invalid-request", "fleet must be a short token");
			}
			const record = await deps.bus.registry.fleet(fleetId);
			if (record === undefined || record.tenant !== deps.tenant)
				return refuse("fleet-unknown", `no fleet ${id}`, { fleet: id });
			return { ok: true, value: record };
		},
	};
	return ctx;
}

export async function withRetry<T>(
	ctx: Ctx,
	attempt: (index: MembershipIndex) => Promise<Outcome<T> | "conflict">,
): Promise<Outcome<T>> {
	for (let i = 0; i < MAX_ATTEMPTS; i += 1) {
		const result = await attempt(await ctx.catchUp());
		if (result !== "conflict") return result;
	}
	return refuse("conflict", "another writer kept winning the compare-and-set");
}

export function principalKey(principal: PrincipalRef): string {
	return `${principal.kind}:${principal.id}`;
}

export function personSubject(person: Person): PolicyActor {
	return { identity: principalKey(person.principal), tags: person.tags };
}

export function actorOf(caller: VerifiedToken | undefined): PrincipalRef {
	if (caller === undefined) return AUTHORITY_ACTOR;
	if (caller.kind === "person" || caller.kind === "account")
		return caller.principal;
	if (caller.kind === "member") return { kind: "agent", id: caller.memberId };
	return { kind: "service", id: `${caller.issuer}#${caller.subject}` };
}

export function asPerson(
	deps: AuthorityDeps,
	caller: VerifiedToken | undefined,
): Outcome<Person> {
	if (caller === undefined || caller.kind !== "person")
		return refuse("unauthenticated", "this route needs a person token");
	if (caller.tenant !== deps.tenant)
		return refuse("forbidden", "the person token is for another tenant");
	return { ok: true, value: caller };
}

export function asDevice(
	deps: AuthorityDeps,
	caller: VerifiedToken | undefined,
): Outcome<Device> {
	if (caller === undefined || caller.kind !== "member")
		return refuse("unauthenticated", "this route needs a device credential");
	if (caller.tenant !== deps.tenant)
		return refuse("forbidden", "the credential is for another tenant");
	return { ok: true, value: caller };
}

export function asReader(
	deps: AuthorityDeps,
	caller: VerifiedToken | undefined,
): Outcome<VerifiedToken> {
	if (
		caller === undefined ||
		(caller.kind !== "person" &&
			caller.kind !== "member" &&
			caller.kind !== "account")
	)
		return refuse("unauthenticated", "this route needs a credential");
	if (caller.tenant !== deps.tenant)
		return refuse("forbidden", "the credential is for another tenant");
	return { ok: true, value: caller };
}

export function stateRefusal<T>(record: MemberRecord): Outcome<T> | undefined {
	switch (record.state) {
		case MemberState.ACTIVE:
			return undefined;
		case MemberState.PENDING:
			return refuse("approval-pending", `${record.memberId} is pending`);
		case MemberState.SUSPENDED:
			return refuse("member-suspended", `${record.memberId} is suspended`);
		case MemberState.LOCKED:
			return refuse("member-locked", `${record.memberId} is locked`);
		case MemberState.REVOKED:
			return refuse("member-revoked", `${record.memberId} is revoked`);
		default:
			return refuse("forbidden", `${record.memberId} is not active`);
	}
}

export type { FleetEventType };
export { refuse };
