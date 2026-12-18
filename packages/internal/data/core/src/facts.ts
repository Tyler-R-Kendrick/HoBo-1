/**
 * Migration facts and the migration aggregate (ADR-0177 decision 7).
 *
 * A migration is event-sourced like everything else: an executor emits
 * `migration.*` facts, the aggregate state is a fold over them, and resuming
 * after a crash or a hold is replaying that fold and continuing from the last
 * completed phase. Facts carry positions, counts, and digests — never a
 * record, never a credential.
 *
 * No new event family. The existing `migration.*` family gains `Held`,
 * `Resumed`, and `Completed`, and `PhaseApplied` carries the phase names of
 * the uniform phase model alongside the original expand/backfill/contract.
 *
 * Three facts are written *ahead* of what they describe. `FenceRequested` is
 * appended before a write fence is raised, `PhaseIntended` before an in-place
 * phase runs its statements, and `RollbackDecided` before write authority is
 * handed back — as `CutOver` is appended before it is handed over. Every
 * append is a compare-and-set on the head the run read, so a driver whose view
 * of the migration is out of date loses the append and stops before it touches
 * a store.
 *
 * `FenceRaised` follows a raise and records the digest of the token it
 * answered. That digest is how a later run proves a fence it finds standing is
 * this migration's own before it writes through it, adopts it or releases it.
 */

import {
	type EventStore,
	isEventStoreOptimisticConflict,
	type PrincipalRef,
} from "@hobo/core";
import { constantTimeEqual } from "@hobo/core/constant-time";
import {
	assertFactFields,
	journalFactVersion,
	migrationFactSchema,
	unsupportedMigrationEvidence,
} from "./fact-contract.js";

export { migrationFactSchema } from "./fact-contract.js";

import { DataCoreError, JournalConflictError } from "./errors.js";
import {
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
	sha256Hex,
} from "./json.js";
import {
	isMigrationPatternId,
	isSafeHold,
	MIGRATION_PHASES,
	type MigrationPatternId,
	type MigrationPhase,
} from "./patterns.js";
import type { Awaitable } from "./spi.js";

export const MIGRATION_EVENTS = Object.freeze({
	Planned: "migration.Planned",
	SnapshotTaken: "migration.SnapshotTaken",
	PhaseApplied: "migration.PhaseApplied",
	Verified: "migration.Verified",
	CutOver: "migration.CutOver",
	RolledBack: "migration.RolledBack",
	Failed: "migration.Failed",
	Exported: "migration.Exported",
	Imported: "migration.Imported",
	Held: "migration.Held",
	Resumed: "migration.Resumed",
	Completed: "migration.Completed",
	FenceRequested: "migration.FenceRequested",
	RollbackDecided: "migration.RollbackDecided",
	FenceRaised: "migration.FenceRaised",
	PhaseIntended: "migration.PhaseIntended",
} as const);

export type MigrationEventType =
	(typeof MIGRATION_EVENTS)[keyof typeof MIGRATION_EVENTS];

// domain-view:
export interface MigrationFact {
	readonly type: string;
	readonly data: JsonObject;
}

export const MIGRATION_FACT_VERSIONS: Readonly<Record<string, number>> =
	Object.freeze(
		Object.fromEntries(
			Object.values(MIGRATION_EVENTS).map((type) => [
				type,
				migrationFactSchema(type).version,
			]),
		),
	);

export function migrationFactVersion(type: string): number {
	return migrationFactSchema(type).version;
}

/**
 * What a journal records of a fence token. A fence token is a write-authority
 * credential: whoever presents it writes through the fence. A journal is
 * evidence, read by people and systems that must not gain that authority, so
 * it carries only this digest — enough for a resumed run to recognise the
 * fence a decision was made under, not enough to write through it.
 */
export function fenceTokenDigest(fenceToken: string): string {
	return `sha256:${sha256Hex(fenceToken)}`;
}

export function fenceTokenMatches(
	held: string | undefined,
	presented: string | undefined,
): boolean {
	return constantTimeEqual(held, presented);
}

function assertMigrationFact(migrationId: string, fact: MigrationFact): void {
	if (!isJsonObject(fact) || !isJsonString(fact.type))
		throw unsupportedMigrationEvidence();
	const { type, data } = fact;
	assertFactFields(type, data);
	if (data.migrationId !== migrationId) throw unsupportedMigrationEvidence();
	const checkpoint = data.checkpoint;
	for (const body of [
		data,
		...(isJsonObject(checkpoint) ? [checkpoint] : []),
	]) {
		const digest = body.fenceTokenDigest;
		if (
			digest !== undefined &&
			(!isJsonString(digest) || !/^sha256:[a-f0-9]{64}$/u.test(digest))
		)
			throw unsupportedMigrationEvidence();
	}
	if (type === MIGRATION_EVENTS.Planned) {
		const { pattern, realization, profile } = data;
		if (!isJsonString(pattern) || !isMigrationPatternId(pattern))
			throw unsupportedMigrationEvidence();
		if (
			(pattern === "snapshot-and-tail" || pattern === "offline-copy") &&
			!isRealization(realization)
		)
			throw unsupportedMigrationEvidence();
		if (
			(realization === "native") !==
			(isJsonString(profile) && profile.length > 0)
		)
			throw unsupportedMigrationEvidence();
	}
}

const ROUTE_STREAM = /^trails-route:[a-f0-9]{64}$/u;
const ROUTE_FACTS = new Set([
	"trails.RouteInitialized",
	"trails.RouteGeneration",
	"trails.RouteFlipped",
]);

function assertJournalFact(id: string, fact: MigrationFact): void {
	if (!ROUTE_STREAM.test(id)) {
		assertMigrationFact(id, fact);
		return;
	}
	if (
		!isJsonObject(fact) ||
		!isJsonString(fact.type) ||
		!ROUTE_FACTS.has(fact.type)
	)
		throw unsupportedMigrationEvidence();
	assertFactFields(fact.type, fact.data);
}

function assertJournalFacts(id: string, facts: readonly MigrationFact[]): void {
	if (!ROUTE_STREAM.test(id)) {
		assertMigrationFacts(id, facts);
		return;
	}
	if (facts.length && facts[0]?.type !== "trails.RouteInitialized")
		throw unsupportedMigrationEvidence();
	for (const fact of facts) assertJournalFact(id, fact);
}

export function assertMigrationFacts(
	migrationId: string,
	facts: readonly MigrationFact[],
): void {
	if (facts.length && facts[0]?.type !== MIGRATION_EVENTS.Planned)
		throw unsupportedMigrationEvidence();
	let pattern: JsonValue | undefined;
	let terminal = false;
	let firstFence: JsonValue | undefined;
	let sourceDigest: JsonValue | undefined;
	let cutoverDigest: JsonValue | undefined;
	for (const fact of facts) {
		assertMigrationFact(migrationId, fact);
		if (terminal) continue;
		const { type, data } = fact;
		if (type === MIGRATION_EVENTS.Planned) {
			if (pattern !== undefined) throw unsupportedMigrationEvidence();
			pattern = data.pattern;
		}
		terminal =
			type === MIGRATION_EVENTS.Completed ||
			type === MIGRATION_EVENTS.RolledBack ||
			(pattern === "in-place-evolve" && type === MIGRATION_EVENTS.CutOver);
		if (pattern !== "snapshot-and-tail" && pattern !== "offline-copy") continue;
		if (type === MIGRATION_EVENTS.FenceRequested && data.side === "source") {
			firstFence ??= data.requestedAt;
			sourceDigest = undefined;
		}
		if (type === MIGRATION_EVENTS.FenceRaised && data.side === "source") {
			if (firstFence === undefined) throw unsupportedMigrationEvidence();
			sourceDigest = data.fenceTokenDigest;
		}
		if (type === MIGRATION_EVENTS.CutOver) {
			if (
				sourceDigest === undefined ||
				sourceDigest !== data.fenceTokenDigest ||
				firstFence !== data.fencedFrom
			)
				throw unsupportedMigrationEvidence();
			cutoverDigest = sourceDigest;
		}
		if (
			type === MIGRATION_EVENTS.PhaseApplied &&
			data.phase === "fence-and-flip"
		) {
			const checkpoint = data.checkpoint;
			if (
				cutoverDigest === undefined ||
				!isJsonObject(checkpoint) ||
				checkpoint.fenceTokenDigest !== cutoverDigest
			)
				throw unsupportedMigrationEvidence();
		}
	}
}

export const FENCE_SIDES = ["source", "target"] as const;
export type FenceSide = (typeof FENCE_SIDES)[number];

export const MIGRATION_REALIZATIONS = ["native", "hub"] as const;
export type MigrationRealization = (typeof MIGRATION_REALIZATIONS)[number];

function isRealization(
	value: JsonValue | undefined,
): value is MigrationRealization {
	return (
		isJsonString(value) &&
		(MIGRATION_REALIZATIONS as readonly string[]).includes(value)
	);
}

export const MIGRATION_STATUSES = [
	"new",
	"running",
	"held",
	"completed",
	"rolled-back",
	"failed",
] as const;
export type MigrationStatus = (typeof MIGRATION_STATUSES)[number];

// domain-view:
export interface MigrationState {
	readonly migrationId: string;
	readonly status: MigrationStatus;
	readonly pattern?: MigrationPatternId;
	readonly realization?: MigrationRealization;
	readonly profile?: string;
	readonly completedPhases: readonly MigrationPhase[];
	readonly checkpoints: Readonly<Partial<Record<MigrationPhase, JsonObject>>>;
	readonly cutOver: boolean;
	/**
	 * A rollback was decided and journaled. Until `RolledBack` follows, a
	 * resumed run finishes handing authority back; it consults nobody again.
	 */
	readonly rollbackDecided: boolean;
	readonly heldAt?: MigrationPhase;
	readonly heldReason?: string;
}

export function initialMigrationState(migrationId: string): MigrationState {
	return Object.freeze({
		migrationId,
		status: "new",
		completedPhases: Object.freeze([]),
		checkpoints: Object.freeze({}),
		cutOver: false,
		rollbackDecided: false,
	});
}

function isPhase(value: JsonValue | undefined): value is MigrationPhase {
	return (
		isJsonString(value) &&
		(MIGRATION_PHASES as readonly string[]).includes(value)
	);
}

export function evolveMigration(
	state: MigrationState,
	fact: MigrationFact,
): MigrationState {
	assertMigrationFact(state.migrationId, fact);
	if (state.status === "completed" || state.status === "rolled-back") {
		return state;
	}
	const { data } = fact;
	switch (fact.type) {
		case MIGRATION_EVENTS.Planned: {
			const pattern = data.pattern;
			const realization = data.realization;
			const profile = data.profile;
			return Object.freeze({
				...state,
				status: "running",
				...(isJsonString(pattern) && isMigrationPatternId(pattern)
					? { pattern }
					: undefined),
				...(isRealization(realization) ? { realization } : undefined),
				...(isJsonString(profile) ? { profile } : undefined),
			});
		}
		case MIGRATION_EVENTS.PhaseApplied: {
			const phase = data.phase;

			if (!isPhase(phase)) return state;
			const checkpoint = isJsonObject(data.checkpoint) ? data.checkpoint : {};
			const { heldAt: _heldAt, heldReason: _heldReason, ...rest } = state;
			return Object.freeze({
				...rest,
				status: "running",
				completedPhases: Object.freeze(
					state.completedPhases.includes(phase)
						? [...state.completedPhases]
						: [...state.completedPhases, phase],
				),
				checkpoints: Object.freeze({
					...state.checkpoints,
					[phase]: checkpoint,
				}),
			});
		}
		case MIGRATION_EVENTS.CutOver:
			return Object.freeze({ ...state, cutOver: true });
		case MIGRATION_EVENTS.Held: {
			const phase = data.phase;
			const reason = data.reason;
			return Object.freeze({
				...state,
				status: "held",
				...(isPhase(phase) ? { heldAt: phase } : undefined),
				...(isJsonString(reason) ? { heldReason: reason } : undefined),
			});
		}
		case MIGRATION_EVENTS.Resumed: {
			const { heldAt: _heldAt, heldReason: _heldReason, ...rest } = state;
			return Object.freeze({ ...rest, status: "running" });
		}
		case MIGRATION_EVENTS.RollbackDecided:
			return Object.freeze({ ...state, rollbackDecided: true });
		case MIGRATION_EVENTS.Completed:
			return Object.freeze({ ...state, status: "completed" });
		case MIGRATION_EVENTS.RolledBack:
			return Object.freeze({ ...state, status: "rolled-back", cutOver: false });
		case MIGRATION_EVENTS.Failed:
			return Object.freeze({ ...state, status: "failed" });
		default:
			return state;
	}
}

export function foldMigration(
	migrationId: string,
	facts: readonly MigrationFact[],
): MigrationState {
	let state = initialMigrationState(migrationId);
	assertMigrationFacts(migrationId, facts);
	for (const fact of facts) state = evolveMigration(state, fact);
	return state;
}

export function assertHoldable(phase: MigrationPhase): void {
	if (!isSafeHold(phase)) {
		throw new DataCoreError(
			"ILLEGAL_PHASE_TRANSITION",
			`${phase} is not a safe hold; it must complete or compensate`,
			{ detail: { phase } },
		);
	}
}

export interface MigrationJournal {
	load(migrationId: string): Awaitable<readonly MigrationFact[]>;
	append(
		migrationId: string,
		fact: MigrationFact,
		expectedCount: number,
	): Awaitable<void>;
}

export function createMemoryMigrationJournal(): MigrationJournal {
	const streams = new Map<string, MigrationFact[]>();
	return Object.freeze({
		load(migrationId: string): readonly MigrationFact[] {
			const facts = streams.get(migrationId) ?? [];
			assertJournalFacts(migrationId, facts);
			return Object.freeze(structuredClone(facts));
		},
		append(
			migrationId: string,
			fact: MigrationFact,
			expectedCount: number,
		): void {
			const existing = streams.get(migrationId) ?? [];
			if (existing.length !== expectedCount) {
				throw new JournalConflictError(migrationId, expectedCount);
			}
			assertJournalFact(migrationId, fact);
			existing.push(structuredClone(fact));
			streams.set(migrationId, existing);
		},
	});
}

export interface EventStoreJournalContext {
	readonly tenant: string;
	readonly actor: PrincipalRef;
}

export const MIGRATION_STREAM_PREFIX = "migration:";

export function createEventStoreMigrationJournal(
	store: Pick<EventStore, "append" | "read">,
	context: EventStoreJournalContext,
): MigrationJournal {
	const streamId = (migrationId: string) =>
		`${MIGRATION_STREAM_PREFIX}${migrationId}`;
	return Object.freeze({
		async load(migrationId: string): Promise<readonly MigrationFact[]> {
			const facts: MigrationFact[] = [];
			for await (const event of store.read(streamId(migrationId))) {
				if (
					event.streamId !== streamId(migrationId) ||
					event.seq !== facts.length + 1 ||
					event.tenant !== context.tenant ||
					event.v !== journalFactVersion(event.type) ||
					!isJsonObject(event.data)
				)
					throw unsupportedMigrationEvidence();
				facts.push(Object.freeze({ type: event.type, data: event.data }));
			}
			assertJournalFacts(migrationId, facts);
			return Object.freeze(facts);
		},
		async append(
			migrationId: string,
			fact: MigrationFact,
			expectedCount: number,
		): Promise<void> {
			try {
				assertJournalFact(migrationId, fact);
				await store.append(
					streamId(migrationId),
					[
						{
							type: fact.type,
							v: journalFactVersion(fact.type),
							data: fact.data,
						},
					],
					{
						expectedSeq: expectedCount,
						actor: context.actor,
						tenant: context.tenant,
					},
				);
			} catch (error) {
				if (error instanceof Error && isEventStoreOptimisticConflict(error)) {
					throw new JournalConflictError(migrationId, expectedCount, {
						cause: error,
					});
				}
				throw error;
			}
		},
	});
}
