/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unknown-parameters, anti-slop/no-conditional-empty-object-spread -- SQL row shape is validated before each cast; conformance tests cover transitions */

import { randomUUID } from "node:crypto";
import { clone, create } from "@bufbuild/protobuf";
import { openSqlite, type SqliteConnection } from "@hobo/core/sqlite";
import { z } from "zod";
import {
	type AssignmentEvent,
	AssignmentEventSchema,
	AssignmentEventType,
	AssignmentRejectionCode,
	type CapacityGroup,
	CapacityGroupSchema,
	type CiDemand,
	CiDemandSchema,
	type ControllerIncarnation,
	ControllerIncarnationSchema,
	type Effect,
	EffectSchema,
	type ExecutionClaim,
	ExecutionClaimSchema,
	type ExecutionProfile,
	ExecutionProfileSchema,
	type OfferAdmission,
	OfferAdmissionSchema,
	type Outbox,
	OutboxSchema,
	type RunnerSlot,
	RunnerSlotSchema,
	type WorkerDelivery,
	WorkerDeliverySchema,
	WorkerObservationSchema,
} from "../_generated/fleet_pb.js";
import {
	authorizedClaim,
	checkAdmission,
	checkAssignment,
	checkExistingClaim,
	checkGroup,
	checkOffer,
	checkReservationPlan,
	checkReservationRevision,
	checkSettlement,
	checkStartGroup,
	checkUnboundSlot,
	leaseDuration,
	mergeDemand,
	positiveInteger,
	rejectReservation,
	requireFleetRecord,
	reservationRecords,
} from "./fleet-decisions.js";
import {
	executionAccountId,
	executionKeyId,
	type ParsedCiDemand,
	type ParsedControllerIncarnation,
	type ParsedExecutionProfile,
	type ParsedObservation,
	type ParsedStartBindingInput,
	type StrictJsonCodec,
	strictJson,
} from "./parse.js";
import {
	type RunnerSlotState,
	rejectFleet,
	transitionCapacityGroup,
	transitionCiDemand,
	transitionEffect,
	transitionExecutionClaim,
	transitionRunnerSlot,
} from "./state-machine.js";
import type {
	CompleteExecutionInput,
	EffectClaimInput,
	EffectFenceInput,
	ReleaseUnacceptedStartInput,
	ReserveCapacityInput,
	StrictFleetStore,
} from "./strict-store.js";

const Body = z.object({ body: z.string() });
const Now = z.object({ now: z.string() });
const FenceRow = z.object({
	id: z.string(),
	expires_at: z.string(),
});
const TIME = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

function body(row: unknown): string {
	return Body.parse(row).body;
}

export class SqliteStrictFleetStore implements StrictFleetStore {
	private readonly db: SqliteConnection;

	constructor(
		path: string,
		private readonly codec: StrictJsonCodec = strictJson,
	) {
		this.db = openSqlite(path);
		this.db.exec(`
			PRAGMA foreign_keys = ON;
			PRAGMA journal_mode = WAL;
			PRAGMA busy_timeout = 5000;
			CREATE TABLE IF NOT EXISTS fleet_incarnations (
				id TEXT PRIMARY KEY, current INTEGER NOT NULL, body TEXT NOT NULL);
			CREATE UNIQUE INDEX IF NOT EXISTS fleet_one_incarnation
				ON fleet_incarnations(current) WHERE current = 1;
			CREATE TABLE IF NOT EXISTS fleet_profiles (
				id TEXT PRIMARY KEY, body TEXT NOT NULL);
			CREATE TABLE IF NOT EXISTS fleet_offers (
				offer_id TEXT PRIMARY KEY, account_id TEXT NOT NULL,
				observation_hash TEXT NOT NULL, policy_revision INTEGER NOT NULL,
				state TEXT NOT NULL, body TEXT NOT NULL);
			CREATE TABLE IF NOT EXISTS fleet_demands (
				key TEXT PRIMARY KEY, account_id TEXT NOT NULL, state TEXT NOT NULL,
				policy_revision INTEGER NOT NULL, required_profile_id TEXT NOT NULL,
				body TEXT NOT NULL);
			CREATE TABLE IF NOT EXISTS fleet_demand_deliveries (
				delivery_id TEXT PRIMARY KEY, demand_key TEXT NOT NULL);
			CREATE TABLE IF NOT EXISTS fleet_capacity_groups (
				id TEXT PRIMARY KEY, account_id TEXT NOT NULL,
				approved_units INTEGER NOT NULL, reserved_units INTEGER NOT NULL,
				seq INTEGER NOT NULL, state TEXT NOT NULL, body TEXT NOT NULL,
				CHECK(reserved_units >= 0 AND reserved_units <= approved_units));
			CREATE TABLE IF NOT EXISTS fleet_runner_slots (
				id TEXT PRIMARY KEY, account_id TEXT NOT NULL, offer_id TEXT NOT NULL,
				profile_id TEXT NOT NULL, runner_name TEXT NOT NULL, state TEXT NOT NULL,
				capacity_group_id TEXT NOT NULL, capacity_cost_units INTEGER NOT NULL,
				offer_observation_hash TEXT NOT NULL, binding_secret_hash TEXT NOT NULL,
				incarnation_id TEXT NOT NULL, demand_key TEXT, body TEXT NOT NULL,
				UNIQUE(account_id, runner_name));
			CREATE UNIQUE INDEX IF NOT EXISTS fleet_one_open_slot_per_demand
				ON fleet_runner_slots(demand_key)
				WHERE state IN ('reserved','provisioning','registered','bound');
			CREATE TABLE IF NOT EXISTS fleet_execution_claims (
				id TEXT PRIMARY KEY, key TEXT NOT NULL UNIQUE,
				runner_slot_id TEXT NOT NULL UNIQUE, state TEXT NOT NULL,
				start_authorized_at TEXT NOT NULL, body TEXT NOT NULL);
			CREATE TRIGGER IF NOT EXISTS fleet_start_time_immutable
				BEFORE UPDATE OF start_authorized_at ON fleet_execution_claims
				WHEN OLD.start_authorized_at <> NEW.start_authorized_at
				BEGIN SELECT RAISE(ABORT, 'start authorization time is immutable'); END;
			CREATE TABLE IF NOT EXISTS fleet_effects (
				id TEXT PRIMARY KEY, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL,
				kind TEXT NOT NULL, sequence INTEGER NOT NULL, state TEXT NOT NULL,
				idempotency_key TEXT NOT NULL, provider_scope TEXT NOT NULL,
				next_fence INTEGER NOT NULL, body TEXT NOT NULL,
				UNIQUE(subject_type, subject_id, kind, sequence),
				UNIQUE(provider_scope, idempotency_key));
			CREATE TABLE IF NOT EXISTS fleet_outbox (
				id TEXT PRIMARY KEY, effect_id TEXT NOT NULL UNIQUE,
				state TEXT NOT NULL, body TEXT NOT NULL);
			CREATE TABLE IF NOT EXISTS fleet_deliveries (
				id TEXT PRIMARY KEY, effect_id TEXT NOT NULL, worker_id TEXT NOT NULL,
				owner_epoch INTEGER NOT NULL, fence INTEGER NOT NULL,
				expires_at TEXT NOT NULL, state TEXT NOT NULL, body TEXT NOT NULL,
				UNIQUE(effect_id, fence));
			CREATE UNIQUE INDEX IF NOT EXISTS fleet_one_active_delivery
				ON fleet_deliveries(effect_id) WHERE state = 'claimed';
			CREATE TABLE IF NOT EXISTS fleet_observations (
				worker_id TEXT NOT NULL, sequence INTEGER NOT NULL, body TEXT NOT NULL,
				PRIMARY KEY(worker_id, sequence));
			CREATE TABLE IF NOT EXISTS fleet_observation_watermarks (
				worker_id TEXT PRIMARY KEY, account_id TEXT NOT NULL, sequence INTEGER NOT NULL);
			CREATE TABLE IF NOT EXISTS fleet_capacity_releases (
				claim_id TEXT PRIMARY KEY, capacity_group_id TEXT NOT NULL,
				units INTEGER NOT NULL, released_at TEXT NOT NULL);
			CREATE TABLE IF NOT EXISTS fleet_events (
				seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
				body TEXT NOT NULL);
		`);
	}

	initialize(): Promise<void> {
		return Promise.resolve();
	}

	close(): void {
		this.db.close();
	}

	private tx<T>(fn: () => T): Promise<T> {
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const result = fn();
			this.db.exec("COMMIT");
			return Promise.resolve(result);
		} catch (error) {
			this.db.exec("ROLLBACK");
			return Promise.reject(error);
		}
	}

	private read<T>(fn: () => T): Promise<T> {
		try {
			return Promise.resolve(fn());
		} catch (error) {
			return Promise.reject(error);
		}
	}

	private now(): string {
		return Now.parse(this.db.prepare(`SELECT ${TIME} AS now`).get()).now;
	}

	private expiry(leaseMs: number): string {
		return Now.parse(
			this.db
				.prepare(
					`SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now',printf('%f seconds', ? / 1000.0)) AS now`,
				)
				.get(leaseMs),
		).now;
	}

	private event(
		type: AssignmentEventType,
		at: string,
		accountId: string,
		subjectType: string,
		subjectId: string,
		executionKey?: import("../_generated/fleet_pb.js").ExecutionKey,
		incarnationId?: string,
	): void {
		const id = randomUUID();
		const event = create(AssignmentEventSchema, {
			id,
			type,
			at,
			accountId,
			subjectType,
			subjectId,
			...(executionKey ? { executionKey } : {}),
			...(incarnationId ? { incarnationId } : {}),
		});
		this.db
			.prepare("INSERT INTO fleet_events(id,body) VALUES(?,?)")
			.run(id, this.codec.write(AssignmentEventSchema, event));
	}

	private demandInside(key: string): CiDemand | undefined {
		const row = this.db
			.prepare("SELECT body FROM fleet_demands WHERE key=?")
			.get(key);
		return row ? this.codec.read(CiDemandSchema, body(row)) : undefined;
	}

	private slotInside(id: string): RunnerSlot | undefined {
		const row = this.db
			.prepare("SELECT body FROM fleet_runner_slots WHERE id=?")
			.get(id);
		return row ? this.codec.read(RunnerSlotSchema, body(row)) : undefined;
	}

	private claimInside(key: string): ExecutionClaim | undefined {
		const row = this.db
			.prepare("SELECT body FROM fleet_execution_claims WHERE key=?")
			.get(key);
		return row ? this.codec.read(ExecutionClaimSchema, body(row)) : undefined;
	}

	private claimByIdInside(id: string): ExecutionClaim | undefined {
		const row = this.db
			.prepare("SELECT body FROM fleet_execution_claims WHERE id=?")
			.get(id);
		return row ? this.codec.read(ExecutionClaimSchema, body(row)) : undefined;
	}

	private capacityInside(id: string): CapacityGroup | undefined {
		const row = this.db
			.prepare("SELECT body FROM fleet_capacity_groups WHERE id=?")
			.get(id);
		return row ? this.codec.read(CapacityGroupSchema, body(row)) : undefined;
	}

	private effectInside(id: string): Effect | undefined {
		const row = this.db
			.prepare("SELECT body FROM fleet_effects WHERE id=?")
			.get(id);
		return row ? this.codec.read(EffectSchema, body(row)) : undefined;
	}

	private offerInside(id: string): OfferAdmission | undefined {
		const row = this.db
			.prepare("SELECT body FROM fleet_offers WHERE offer_id=?")
			.get(id);
		return row ? this.codec.read(OfferAdmissionSchema, body(row)) : undefined;
	}

	private profileInside(id: string): ExecutionProfile | undefined {
		const row = this.db
			.prepare("SELECT body FROM fleet_profiles WHERE id=?")
			.get(id);
		return row ? this.codec.read(ExecutionProfileSchema, body(row)) : undefined;
	}

	private saveDemand(demand: CiDemand): void {
		const key = executionKeyId(demand.key, this.codec);
		this.db
			.prepare("UPDATE fleet_demands SET state=?,body=? WHERE key=?")
			.run(demand.state, this.codec.write(CiDemandSchema, demand), key);
	}

	private saveSlot(slot: RunnerSlot): void {
		this.db
			.prepare("UPDATE fleet_runner_slots SET state=?,body=? WHERE id=?")
			.run(slot.state, this.codec.write(RunnerSlotSchema, slot), slot.id);
	}

	private saveClaim(claim: ExecutionClaim): void {
		this.db
			.prepare("UPDATE fleet_execution_claims SET state=?,body=? WHERE id=?")
			.run(
				claim.state,
				this.codec.write(ExecutionClaimSchema, claim),
				claim.id,
			);
	}

	private saveCapacity(group: CapacityGroup): void {
		this.db
			.prepare(
				"UPDATE fleet_capacity_groups SET approved_units=?,reserved_units=?,seq=?,state=?,body=? WHERE id=?",
			)
			.run(
				group.approvedUnits,
				group.reservedUnits,
				group.seq,
				group.state,
				this.codec.write(CapacityGroupSchema, group),
				group.id,
			);
	}

	private saveEffect(effect: Effect): void {
		this.db
			.prepare("UPDATE fleet_effects SET state=?,body=? WHERE id=?")
			.run(effect.state, this.codec.write(EffectSchema, effect), effect.id);
	}

	private saveOutbox(outbox: Outbox): void {
		this.db
			.prepare("UPDATE fleet_outbox SET state=?,body=? WHERE effect_id=?")
			.run(
				outbox.state,
				this.codec.write(OutboxSchema, outbox),
				outbox.effectId,
			);
	}

	private outboxInside(effectId: string): Outbox | undefined {
		const row = this.db
			.prepare("SELECT body FROM fleet_outbox WHERE effect_id=?")
			.get(effectId);
		return row ? this.codec.read(OutboxSchema, body(row)) : undefined;
	}

	createIncarnation(incarnation: ParsedControllerIncarnation): Promise<void> {
		return this.tx(() => {
			this.db.exec("UPDATE fleet_incarnations SET current=0 WHERE current=1");
			this.db
				.prepare(
					"INSERT INTO fleet_incarnations(id,current,body) VALUES(?,1,?)",
				)
				.run(
					incarnation.id,
					this.codec.write(ControllerIncarnationSchema, incarnation),
				);
			this.event(
				AssignmentEventType.FLEET_EVENT_TYPE_CONTROLLER_INCARNATION_CREATED,
				incarnation.createdAt,
				"system",
				"controller-incarnation",
				incarnation.id,
				undefined,
				incarnation.id,
			);
		});
	}

	currentIncarnation(): Promise<ControllerIncarnation | undefined> {
		return this.read(() => {
			const row = this.db
				.prepare("SELECT body FROM fleet_incarnations WHERE current=1")
				.get();
			return row
				? this.codec.read(ControllerIncarnationSchema, body(row))
				: undefined;
		});
	}

	putExecutionProfile(profile: ParsedExecutionProfile): Promise<void> {
		return this.tx(() => {
			const existing = this.profileInside(profile.id);
			if (
				existing &&
				this.codec.write(ExecutionProfileSchema, existing) !==
					this.codec.write(ExecutionProfileSchema, profile)
			)
				rejectFleet(
					AssignmentRejectionCode.FLEET_REJECTION_CODE_PROFILE_INCOMPATIBLE,
					"execution profile definitions are immutable",
				);
			this.db
				.prepare(
					"INSERT INTO fleet_profiles(id,body) VALUES(?,?) ON CONFLICT(id) DO NOTHING",
				)
				.run(profile.id, this.codec.write(ExecutionProfileSchema, profile));
		});
	}

	putOfferAdmission(
		offer: import("./parse.js").ParsedOfferAdmission,
	): Promise<void> {
		return this.tx(() => {
			this.db
				.prepare(
					`INSERT INTO fleet_offers(offer_id,account_id,observation_hash,policy_revision,state,body)
					 VALUES(?,?,?,?,?,?) ON CONFLICT(offer_id) DO UPDATE SET
					 observation_hash=excluded.observation_hash,policy_revision=excluded.policy_revision,
					 state=excluded.state,body=excluded.body`,
				)
				.run(
					offer.offerId,
					offer.accountId,
					offer.observationHash,
					offer.policyRevision,
					offer.state,
					this.codec.write(OfferAdmissionSchema, offer),
				);
		});
	}

	putCapacityGroup(
		group: import("./parse.js").ParsedCapacityGroup,
	): Promise<CapacityGroup> {
		return this.tx(() => {
			const existing = this.capacityInside(group.id);
			if (!existing) {
				if (group.seq !== 0)
					rejectFleet(
						AssignmentRejectionCode.FLEET_REJECTION_CODE_CAPACITY_CONFLICT,
						"new capacity sequence must be zero",
					);
				this.db
					.prepare(
						"INSERT INTO fleet_capacity_groups(id,account_id,approved_units,reserved_units,seq,state,body) VALUES(?,?,?,?,?,?,?)",
					)
					.run(
						group.id,
						group.accountId,
						group.approvedUnits,
						group.reservedUnits,
						group.seq,
						group.state,
						this.codec.write(CapacityGroupSchema, group),
					);
				return group;
			}
			if (
				existing.seq !== group.seq ||
				existing.reservedUnits !== group.reservedUnits ||
				existing.accountId !== group.accountId
			)
				rejectFleet(
					AssignmentRejectionCode.FLEET_REJECTION_CODE_CAPACITY_CONFLICT,
					"capacity group update conflict",
				);
			transitionCapacityGroup(
				existing.state as import("./state-machine.js").CapacityGroupState,
				group.state as import("./state-machine.js").CapacityGroupState,
			);
			const updated = clone(CapacityGroupSchema, group);
			updated.seq += 1;
			const changed = this.db
				.prepare(
					"UPDATE fleet_capacity_groups SET approved_units=?,seq=seq+1,state=?,body=? WHERE id=? AND seq=? AND reserved_units=?",
				)
				.run(
					updated.approvedUnits,
					updated.state,
					this.codec.write(CapacityGroupSchema, updated),
					group.id,
					group.seq,
					group.reservedUnits,
				).changes;
			if (changed !== 1)
				rejectFleet(
					AssignmentRejectionCode.FLEET_REJECTION_CODE_CAPACITY_CONFLICT,
					"capacity group update conflict",
				);
			if (updated.state === "quarantined")
				this.event(
					AssignmentEventType.FLEET_EVENT_TYPE_CAPACITY_QUARANTINED,
					this.now(),
					updated.accountId,
					"capacity-group",
					updated.id,
				);
			return updated;
		});
	}

	intake(
		demand: ParsedCiDemand,
	): Promise<{ demand: CiDemand; duplicate: boolean }> {
		return this.tx(() => {
			const key = executionKeyId(demand.key, this.codec);
			for (const deliveryId of demand.sourceDeliveryIds) {
				const row = this.db
					.prepare(
						"SELECT demand_key FROM fleet_demand_deliveries WHERE delivery_id=?",
					)
					.get(deliveryId);
				if (row && z.string().parse(row.demand_key) !== key)
					rejectFleet(
						AssignmentRejectionCode.FLEET_REJECTION_CODE_DEMAND_CONFLICT,
						"source delivery belongs to another demand",
					);
			}
			const existing = this.demandInside(key);
			if (!existing) {
				this.db
					.prepare(
						"INSERT INTO fleet_demands(key,account_id,state,policy_revision,required_profile_id,body) VALUES(?,?,?,?,?,?)",
					)
					.run(
						key,
						executionAccountId(demand.key),
						demand.state,
						demand.policyRevision,
						demand.requiredProfileId,
						this.codec.write(CiDemandSchema, demand),
					);
				for (const deliveryId of demand.sourceDeliveryIds)
					this.db
						.prepare(
							"INSERT INTO fleet_demand_deliveries(delivery_id,demand_key) VALUES(?,?)",
						)
						.run(deliveryId, key);
				this.event(
					AssignmentEventType.FLEET_EVENT_TYPE_DEMAND_OBSERVED,
					demand.lastObservedAt,
					executionAccountId(demand.key),
					"demand",
					key,
					demand.key,
				);
				return { demand, duplicate: false };
			}
			const updated = mergeDemand(existing, demand);
			for (const deliveryId of demand.sourceDeliveryIds)
				this.db
					.prepare(
						"INSERT INTO fleet_demand_deliveries(delivery_id,demand_key) VALUES(?,?) ON CONFLICT(delivery_id) DO NOTHING",
					)
					.run(deliveryId, key);
			this.saveDemand(updated);
			this.event(
				AssignmentEventType.FLEET_EVENT_TYPE_DEMAND_DEDUPLICATED,
				updated.lastObservedAt,
				executionAccountId(demand.key),
				"demand",
				key,
				demand.key,
			);
			return { demand: updated, duplicate: true };
		});
	}

	reserveCapacity(input: ReserveCapacityInput): Promise<RunnerSlot> {
		return this.tx(() => {
			checkReservationRevision(input);
			const key = executionKeyId(input.demandKey, this.codec);
			const demand = this.demandInside(key);
			requireFleetRecord(demand, "demand");
			const current = this.currentIncarnationSync();
			checkAdmission(input, demand, current);
			if (
				!["observed", "eligible"].includes(demand.state) ||
				this.claimInside(key)
			)
				rejectFleet(
					AssignmentRejectionCode.FLEET_REJECTION_CODE_DEMAND_CONFLICT,
					"demand is not available for admission",
				);
			const offer = this.offerInside(input.slot.offerId);
			checkOffer(input, offer);
			const profile = this.profileInside(input.slot.profileId);
			checkReservationPlan(input, profile);
			const group = this.capacityInside(input.slot.capacityGroupId);
			checkGroup(input, group);
			const openSlot = this.db
				.prepare(
					`SELECT id FROM fleet_runner_slots
					 WHERE demand_key=? AND state IN ('reserved','provisioning','registered','bound')`,
				)
				.get(key);
			if (openSlot)
				rejectFleet(
					AssignmentRejectionCode.FLEET_REJECTION_CODE_DEMAND_CONFLICT,
					"demand already has an open capacity reservation",
				);
			const reserved = this.db
				.prepare(
					`UPDATE fleet_capacity_groups SET reserved_units=reserved_units+?,seq=seq+1
					 WHERE id=? AND seq=? AND state='active' AND reserved_units+?<=approved_units`,
				)
				.run(
					input.slot.capacityCostUnits,
					group.id,
					input.expectedCapacitySeq,
					input.slot.capacityCostUnits,
				).changes;
			if (reserved !== 1) {
				const latest = this.capacityInside(group.id);
				rejectReservation(input, latest);
			}
			const at = this.now();
			const { slot, effect, outbox } = reservationRecords(input, at);
			this.db
				.prepare(
					`INSERT INTO fleet_runner_slots(id,account_id,offer_id,profile_id,runner_name,state,
					 capacity_group_id,capacity_cost_units,offer_observation_hash,binding_secret_hash,incarnation_id,demand_key,body)
					 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
				)
				.run(
					slot.id,
					slot.accountId,
					slot.offerId,
					slot.profileId,
					slot.runnerName,
					slot.state,
					slot.capacityGroupId,
					slot.capacityCostUnits,
					slot.offerObservationHash,
					slot.bindingSecretHash,
					slot.incarnationId,
					key,
					this.codec.write(RunnerSlotSchema, slot),
				);
			this.db
				.prepare(
					`INSERT INTO fleet_effects(id,subject_type,subject_id,kind,sequence,state,
					 idempotency_key,provider_scope,next_fence,body) VALUES(?,?,?,?,?,?,?,?,0,?)`,
				)
				.run(
					effect.id,
					effect.subjectType,
					effect.subjectId,
					effect.kind,
					effect.sequence,
					effect.state,
					effect.idempotencyKey,
					effect.providerScope,
					this.codec.write(EffectSchema, effect),
				);
			this.db
				.prepare(
					"INSERT INTO fleet_outbox(id,effect_id,state,body) VALUES(?,?,?,?)",
				)
				.run(
					outbox.id,
					outbox.effectId,
					outbox.state,
					this.codec.write(OutboxSchema, outbox),
				);
			const updatedGroup = clone(CapacityGroupSchema, group);
			updatedGroup.reservedUnits += slot.capacityCostUnits;
			updatedGroup.seq += 1;
			this.saveCapacity(updatedGroup);
			const updatedDemand = clone(CiDemandSchema, demand);
			transitionCiDemand(
				demand.state as import("./state-machine.js").CiDemandState,
				"eligible",
			);
			updatedDemand.state = "eligible";
			this.saveDemand(updatedDemand);
			this.event(
				AssignmentEventType.FLEET_EVENT_TYPE_CAPACITY_RESERVED,
				at,
				slot.accountId,
				"runner-slot",
				slot.id,
				input.demandKey,
				current.id,
			);
			this.event(
				AssignmentEventType.FLEET_EVENT_TYPE_EFFECT_PLANNED,
				at,
				slot.accountId,
				"effect",
				effect.id,
				input.demandKey,
				current.id,
			);
			return slot;
		});
	}

	private currentIncarnationSync(): ControllerIncarnation | undefined {
		const row = this.db
			.prepare("SELECT body FROM fleet_incarnations WHERE current=1")
			.get();
		return row
			? this.codec.read(ControllerIncarnationSchema, body(row))
			: undefined;
	}

	transitionRunnerSlot(
		id: string,
		expected: RunnerSlotState,
		next: RunnerSlotState,
		externalRunnerId?: string,
	): Promise<RunnerSlot> {
		return this.tx(() => {
			const slot = this.slotInside(id);
			requireFleetRecord(slot, "runner slot");
			if (slot.state !== expected)
				rejectFleet(
					AssignmentRejectionCode.FLEET_REJECTION_CODE_INVALID_TRANSITION,
					`runner slot expected ${expected}, found ${slot.state}`,
				);
			transitionRunnerSlot(expected, next);
			if (
				(next === "released" || next === "uncertain") &&
				["reserved", "provisioning", "registered"].includes(expected)
			) {
				const claim = this.db
					.prepare(
						"SELECT key FROM fleet_execution_claims WHERE runner_slot_id=?",
					)
					.get(slot.id);
				if (!claim) {
					const changed = this.db
						.prepare(
							"UPDATE fleet_capacity_groups SET reserved_units=reserved_units-?,seq=seq+1 WHERE id=? AND reserved_units>=?",
						)
						.run(
							slot.capacityCostUnits,
							slot.capacityGroupId,
							slot.capacityCostUnits,
						).changes;
					if (changed !== 1)
						rejectFleet(
							AssignmentRejectionCode.FLEET_REJECTION_CODE_CAPACITY_CONFLICT,
							"capacity release would make reserved units negative",
						);
					const currentGroup = this.capacityInside(slot.capacityGroupId);
					if (currentGroup) {
						const group = clone(CapacityGroupSchema, currentGroup);
						group.reservedUnits -= slot.capacityCostUnits;
						group.seq += 1;
						this.saveCapacity(group);
					}
				}
			}
			slot.state = next;
			if (externalRunnerId !== undefined)
				slot.externalRunnerId = externalRunnerId;
			this.saveSlot(slot);
			this.event(
				AssignmentEventType.FLEET_EVENT_TYPE_RUNNER_SLOT_TRANSITIONED,
				this.now(),
				slot.accountId,
				"runner-slot",
				slot.id,
				undefined,
				slot.incarnationId,
			);
			return slot;
		});
	}

	private assertEffectIncarnationCurrent(effect: Effect): void {
		const slot =
			effect.subjectType === "runner-slot"
				? this.slotInside(effect.subjectId)
				: effect.subjectType === "execution-claim"
					? (() => {
							const claim = this.claimByIdInside(effect.subjectId);
							return claim ? this.slotInside(claim.runnerSlotId) : undefined;
						})()
					: undefined;
		if (!slot) return;
		const current = this.currentIncarnationSync();
		if (!current || slot.incarnationId !== current.id)
			rejectFleet(
				AssignmentRejectionCode.FLEET_REJECTION_CODE_INCARNATION_STALE,
				"effect belongs to a stale controller incarnation",
			);
	}

	claimEffect(input: EffectClaimInput): Promise<WorkerDelivery> {
		leaseDuration(input.leaseMs);
		positiveInteger(input.ownerEpoch, "owner epoch");
		return this.tx(() => {
			const effect = this.effectInside(input.effectId);
			requireFleetRecord(effect, "effect");
			this.assertEffectIncarnationCurrent(effect);
			const now = this.now();
			const activeRow = this.db
				.prepare(
					"SELECT body FROM fleet_deliveries WHERE effect_id=? AND state='claimed'",
				)
				.get(effect.id);
			if (activeRow) {
				const active = this.codec.read(WorkerDeliverySchema, body(activeRow));
				if (active.expiresAt > now) {
					if (
						active.workerId === input.workerId &&
						active.ownerEpoch === input.ownerEpoch
					)
						return active;
					rejectFleet(
						AssignmentRejectionCode.FLEET_REJECTION_CODE_EFFECT_DELIVERY_ACTIVE,
						"another worker holds the active effect delivery",
					);
				}
				active.state = "expired";
				this.db
					.prepare(
						"UPDATE fleet_deliveries SET state='expired',body=? WHERE id=? AND state='claimed'",
					)
					.run(this.codec.write(WorkerDeliverySchema, active), active.id);
				if (effect.state !== "planned")
					rejectFleet(
						AssignmentRejectionCode.FLEET_REJECTION_CODE_EFFECT_NOT_CLAIMABLE,
						"an ambiguous effect cannot be reissued",
					);
			}
			if (effect.state !== "planned")
				rejectFleet(
					AssignmentRejectionCode.FLEET_REJECTION_CODE_EFFECT_NOT_CLAIMABLE,
					"effect is not planned",
				);
			const fenceRow = z
				.object({ next_fence: z.number().int().nonnegative() })
				.parse(
					this.db
						.prepare("SELECT next_fence FROM fleet_effects WHERE id=?")
						.get(effect.id),
				);
			const fence = fenceRow.next_fence + 1;
			const expiresAt = this.expiry(input.leaseMs);
			const delivery = create(WorkerDeliverySchema, {
				id: randomUUID(),
				effectId: effect.id,
				workerId: input.workerId,
				ownerEpoch: input.ownerEpoch,
				fence,
				expiresAt,
				state: "claimed",
			});
			this.db
				.prepare(
					"INSERT INTO fleet_deliveries(id,effect_id,worker_id,owner_epoch,fence,expires_at,state,body) VALUES(?,?,?,?,?,?,?,?)",
				)
				.run(
					delivery.id,
					delivery.effectId,
					delivery.workerId,
					delivery.ownerEpoch,
					delivery.fence,
					delivery.expiresAt,
					delivery.state,
					this.codec.write(WorkerDeliverySchema, delivery),
				);
			this.db
				.prepare("UPDATE fleet_effects SET next_fence=? WHERE id=?")
				.run(fence, effect.id);
			const outbox = this.outboxInside(effect.id);
			if (outbox) {
				outbox.state = "claimed";
				this.saveOutbox(outbox);
			}
			const slot = this.slotInside(effect.subjectId);
			this.event(
				AssignmentEventType.FLEET_EVENT_TYPE_EFFECT_DELIVERY_CLAIMED,
				now,
				slot?.accountId ?? "system",
				"effect",
				effect.id,
				undefined,
				slot?.incarnationId,
			);
			return delivery;
		});
	}

	private fenceInside(input: EffectFenceInput): WorkerDelivery {
		const row = this.db
			.prepare(
				`SELECT id,expires_at FROM fleet_deliveries
				 WHERE effect_id=? AND worker_id=? AND owner_epoch=? AND fence=? AND state='claimed'`,
			)
			.get(input.effectId, input.workerId, input.ownerEpoch, input.fence);
		if (!row)
			rejectFleet(
				AssignmentRejectionCode.FLEET_REJECTION_CODE_STALE_DELIVERY_FENCE,
				"worker, owner epoch or fence is stale",
			);
		const fence = FenceRow.parse(row);
		if (fence.expires_at <= this.now())
			rejectFleet(
				AssignmentRejectionCode.FLEET_REJECTION_CODE_STALE_DELIVERY_FENCE,
				"delivery lease expired",
			);
		const full = this.db
			.prepare("SELECT body FROM fleet_deliveries WHERE id=?")
			.get(fence.id);
		return this.codec.read(WorkerDeliverySchema, body(full));
	}

	renewEffectDelivery(
		input: EffectFenceInput & { leaseMs: number },
	): Promise<WorkerDelivery> {
		leaseDuration(input.leaseMs);
		return this.tx(() => {
			const delivery = this.fenceInside(input);
			delivery.expiresAt = this.expiry(input.leaseMs);
			const changed = this.db
				.prepare(
					`UPDATE fleet_deliveries SET expires_at=?,body=?
					 WHERE id=? AND effect_id=? AND worker_id=? AND owner_epoch=? AND fence=? AND state='claimed'`,
				)
				.run(
					delivery.expiresAt,
					this.codec.write(WorkerDeliverySchema, delivery),
					delivery.id,
					input.effectId,
					input.workerId,
					input.ownerEpoch,
					input.fence,
				).changes;
			if (changed !== 1)
				rejectFleet(
					AssignmentRejectionCode.FLEET_REJECTION_CODE_STALE_DELIVERY_FENCE,
					"delivery renewal fence changed",
				);
			return delivery;
		});
	}

	markEffectDispatching(input: EffectFenceInput): Promise<Effect> {
		return this.tx(() => {
			this.fenceInside(input);
			const effect = this.effectInside(input.effectId);
			requireFleetRecord(effect, "effect");
			this.assertEffectIncarnationCurrent(effect);
			transitionEffect(
				effect.state as import("./state-machine.js").EffectState,
				"dispatching",
			);
			effect.state = "dispatching";
			this.saveEffect(effect);
			const slot = this.slotInside(effect.subjectId);
			this.event(
				AssignmentEventType.FLEET_EVENT_TYPE_EFFECT_DISPATCHING,
				this.now(),
				slot?.accountId ?? "system",
				"effect",
				effect.id,
				undefined,
				slot?.incarnationId,
			);
			return effect;
		});
	}

	acknowledgeEffect(
		input: EffectFenceInput & {
			outcome: "confirmed" | "uncertain" | "pre-mutation-refusal";
		},
	): Promise<Effect> {
		return this.tx(() => {
			const delivery = this.fenceInside(input);
			const effect = this.effectInside(input.effectId);
			requireFleetRecord(effect, "effect");
			this.assertEffectIncarnationCurrent(effect);
			const nextEffect =
				input.outcome === "confirmed"
					? "confirmed"
					: input.outcome === "uncertain"
						? "uncertain"
						: "planned";
			transitionEffect(
				effect.state as import("./state-machine.js").EffectState,
				nextEffect,
			);
			effect.state = nextEffect;
			delivery.state =
				input.outcome === "pre-mutation-refusal" ? "superseded" : "acked";
			this.saveEffect(effect);
			this.db
				.prepare("UPDATE fleet_deliveries SET state=?,body=? WHERE id=?")
				.run(
					delivery.state,
					this.codec.write(WorkerDeliverySchema, delivery),
					delivery.id,
				);
			const outbox = this.outboxInside(effect.id);
			if (outbox) {
				outbox.state =
					nextEffect === "confirmed"
						? "done"
						: nextEffect === "uncertain"
							? "uncertain"
							: "pending";
				this.saveOutbox(outbox);
			}
			const slot = this.slotInside(effect.subjectId);
			this.event(
				nextEffect === "confirmed"
					? AssignmentEventType.FLEET_EVENT_TYPE_EFFECT_CONFIRMED
					: nextEffect === "uncertain"
						? AssignmentEventType.FLEET_EVENT_TYPE_EFFECT_UNCERTAIN
						: AssignmentEventType.FLEET_EVENT_TYPE_EFFECT_PLANNED,
				this.now(),
				slot?.accountId ?? "system",
				"effect",
				effect.id,
				undefined,
				slot?.incarnationId,
			);
			return effect;
		});
	}

	private verifyStart(
		slot: RunnerSlot,
		demand: CiDemand,
		input: ParsedStartBindingInput,
	): void {
		const current = this.currentIncarnationSync();
		checkAssignment(input, slot, demand, current);
		const offer = this.offerInside(slot.offerId);
		if (offer?.state !== "active")
			rejectFleet(
				AssignmentRejectionCode.FLEET_REJECTION_CODE_OFFER_REVOKED,
				"Offer is revoked",
			);
		const group = this.capacityInside(slot.capacityGroupId);
		checkStartGroup(group);
		const profile = this.profileInside(slot.profileId);
		if (profile?.guarantee !== "start-fenced")
			rejectFleet(
				AssignmentRejectionCode.FLEET_REJECTION_CODE_GUARANTEE_REQUIRED,
				"start binding requires a start-fenced profile",
			);
	}

	bindStart(
		input: ParsedStartBindingInput,
	): Promise<{ claim: ExecutionClaim; idempotent: boolean }> {
		return this.tx(() => {
			const slot = this.slotInside(input.slotId);
			requireFleetRecord(slot, "runner slot");
			const key = executionKeyId(input.key, this.codec);
			const existing = this.claimInside(key);
			if (existing) {
				checkExistingClaim(existing, input, slot);
				const demand = this.demandInside(key);
				requireFleetRecord(demand, "actual demand");
				this.verifyStart(slot, demand, input);
				if (existing.profileId !== input.assignment.profileId)
					rejectFleet(
						AssignmentRejectionCode.FLEET_REJECTION_CODE_ASSIGNMENT_MISMATCH,
						"verified assignment does not match the original binding",
					);
				return { claim: existing, idempotent: true };
			}
			if (this.claimByIdInside(input.claimId))
				rejectFleet(
					AssignmentRejectionCode.FLEET_REJECTION_CODE_EXECUTION_ALREADY_CLAIMED,
					"claim id is already used by another execution",
				);
			const demand = this.demandInside(key);
			requireFleetRecord(demand, "actual demand");
			this.verifyStart(slot, demand, input);
			checkUnboundSlot(slot);
			const slotClaim = this.db
				.prepare(
					"SELECT key FROM fleet_execution_claims WHERE runner_slot_id=?",
				)
				.get(slot.id);
			if (slotClaim)
				rejectFleet(
					AssignmentRejectionCode.FLEET_REJECTION_CODE_SLOT_ALREADY_BOUND,
					"runner slot already has an execution claim",
				);
			const at = this.now();
			const claim = authorizedClaim(input, slot, at);
			this.db
				.prepare(
					"INSERT INTO fleet_execution_claims(id,key,runner_slot_id,state,start_authorized_at,body) VALUES(?,?,?,?,?,?)",
				)
				.run(
					claim.id,
					key,
					slot.id,
					claim.state,
					at,
					this.codec.write(ExecutionClaimSchema, claim),
				);
			transitionRunnerSlot("registered", "bound");
			slot.state = "bound";
			this.saveSlot(slot);
			transitionCiDemand(
				demand.state as import("./state-machine.js").CiDemandState,
				"satisfied",
			);
			demand.state = "satisfied";
			this.saveDemand(demand);
			this.event(
				AssignmentEventType.FLEET_EVENT_TYPE_EXECUTION_START_AUTHORIZED,
				at,
				slot.accountId,
				"execution-claim",
				claim.id,
				input.key,
				slot.incarnationId,
			);
			return { claim, idempotent: false };
		});
	}

	releaseUnacceptedStart(input: ReleaseUnacceptedStartInput): Promise<boolean> {
		return this.tx(() => {
			const claim = this.claimByIdInside(input.claimId);
			const key = executionKeyId(input.key, this.codec);
			if (
				claim?.state !== "start-authorized" ||
				claim.runnerSlotId !== input.slotId ||
				executionKeyId(claim.key, this.codec) !== key
			)
				return false;
			const slot = this.slotInside(input.slotId);
			if (slot?.state !== "bound") return false;
			const removed = this.db
				.prepare(
					"DELETE FROM fleet_execution_claims WHERE id=? AND state='start-authorized'",
				)
				.run(input.claimId).changes;
			if (removed !== 1) return false;
			slot.state = "registered";
			this.saveSlot(slot);
			const demand = this.demandInside(key);
			if (demand?.state === "satisfied") {
				const restored = clone(CiDemandSchema, demand);
				restored.state = "eligible";
				this.saveDemand(restored);
			}
			const rows = this.db.prepare("SELECT id, body FROM fleet_events").all();
			for (const row of rows) {
				const parsed = z
					.object({ id: z.string(), body: z.string() })
					.parse(row);
				const event = this.codec.read(AssignmentEventSchema, parsed.body);
				if (
					event.type ===
						AssignmentEventType.FLEET_EVENT_TYPE_EXECUTION_START_AUTHORIZED &&
					event.subjectId === claim.id
				)
					this.db.prepare("DELETE FROM fleet_events WHERE id=?").run(parsed.id);
			}
			return true;
		});
	}

	completeExecution(input: CompleteExecutionInput): Promise<{
		claim: ExecutionClaim;
		settled: boolean;
		capacityReleased: boolean;
	}> {
		return this.tx(() => {
			const initial = this.claimByIdInside(input.claimId);
			requireFleetRecord(initial, "execution claim");
			const slot = this.slotInside(initial.runnerSlotId);
			requireFleetRecord(slot, "claimed runner slot");
			const claim = this.claimByIdInside(input.claimId);
			requireFleetRecord(claim, "execution claim");
			const terminal = checkSettlement(claim, input);
			let settled = false;
			if (!terminal || claim.state === "uncertain") {
				transitionExecutionClaim(
					claim.state as import("./state-machine.js").ExecutionClaimState,
					input.state,
				);
				claim.state = input.state;
				if (input.actualStartedAt)
					claim.actualStartedAt = input.actualStartedAt;
				claim.terminalAt = ["completed", "failed", "cancelled"].includes(
					input.state,
				)
					? this.now()
					: claim.terminalAt;
				this.saveClaim(claim);
				if (slot.state === "bound") {
					transitionRunnerSlot("bound", "draining");
					slot.state = "draining";
					this.saveSlot(slot);
				}
				settled = true;
				const eventType = {
					completed: AssignmentEventType.FLEET_EVENT_TYPE_EXECUTION_COMPLETED,
					failed: AssignmentEventType.FLEET_EVENT_TYPE_EXECUTION_FAILED,
					cancelled: AssignmentEventType.FLEET_EVENT_TYPE_EXECUTION_CANCELLED,
					uncertain: AssignmentEventType.FLEET_EVENT_TYPE_EXECUTION_UNCERTAIN,
				}[input.state];
				this.event(
					eventType,
					this.now(),
					slot.accountId,
					"execution-claim",
					claim.id,
					claim.key,
					claim.incarnationId,
				);
			}
			let capacityReleased = false;
			if (input.teardownConfirmed) {
				const inserted = this.db
					.prepare(
						"INSERT INTO fleet_capacity_releases(claim_id,capacity_group_id,units,released_at) VALUES(?,?,?,?) ON CONFLICT(claim_id) DO NOTHING",
					)
					.run(
						claim.id,
						slot.capacityGroupId,
						slot.capacityCostUnits,
						this.now(),
					).changes;
				if (inserted === 1) {
					const changed = this.db
						.prepare(
							"UPDATE fleet_capacity_groups SET reserved_units=reserved_units-?,seq=seq+1 WHERE id=? AND reserved_units>=?",
						)
						.run(
							slot.capacityCostUnits,
							slot.capacityGroupId,
							slot.capacityCostUnits,
						).changes;
					if (changed !== 1)
						rejectFleet(
							AssignmentRejectionCode.FLEET_REJECTION_CODE_CAPACITY_CONFLICT,
							"capacity release would make reserved units negative",
						);
					const currentGroup = this.capacityInside(slot.capacityGroupId);
					requireFleetRecord(currentGroup, "capacity group");
					const group = clone(CapacityGroupSchema, currentGroup);
					group.reservedUnits -= slot.capacityCostUnits;
					group.seq += 1;
					this.saveCapacity(group);
					transitionRunnerSlot(slot.state as RunnerSlotState, "released");
					slot.state = "released";
					this.saveSlot(slot);
					capacityReleased = true;
					this.event(
						AssignmentEventType.FLEET_EVENT_TYPE_CAPACITY_RELEASED,
						this.now(),
						slot.accountId,
						"capacity-group",
						slot.capacityGroupId,
						claim.key,
						claim.incarnationId,
					);
				}
			}
			return { claim, settled, capacityReleased };
		});
	}

	observe(observation: ParsedObservation): Promise<void> {
		return this.tx(() => {
			const row = this.db
				.prepare(
					"SELECT account_id,sequence FROM fleet_observation_watermarks WHERE worker_id=?",
				)
				.get(observation.workerId);
			if (row) {
				const current = z
					.object({ account_id: z.string(), sequence: z.number().int() })
					.parse(row);
				if (
					current.account_id !== observation.accountId ||
					observation.sequence <= current.sequence
				)
					rejectFleet(
						AssignmentRejectionCode.FLEET_REJECTION_CODE_OBSERVATION_SEQUENCE_REGRESSED,
						"worker observation sequence regressed or account changed",
					);
			}
			this.db
				.prepare(
					"INSERT INTO fleet_observations(worker_id,sequence,body) VALUES(?,?,?)",
				)
				.run(
					observation.workerId,
					observation.sequence,
					this.codec.write(WorkerObservationSchema, observation),
				);
			this.db
				.prepare(
					`INSERT INTO fleet_observation_watermarks(worker_id,account_id,sequence) VALUES(?,?,?)
					 ON CONFLICT(worker_id) DO UPDATE SET sequence=excluded.sequence`,
				)
				.run(observation.workerId, observation.accountId, observation.sequence);
			this.event(
				AssignmentEventType.FLEET_EVENT_TYPE_OBSERVATION_ACCEPTED,
				observation.observedAt,
				observation.accountId,
				"worker",
				observation.workerId,
			);
		});
	}

	demand(
		key: import("./parse.js").ParsedExecutionKey,
	): Promise<CiDemand | undefined> {
		return this.read(() => this.demandInside(executionKeyId(key, this.codec)));
	}

	runnerSlot(id: string): Promise<RunnerSlot | undefined> {
		return this.read(() => this.slotInside(id));
	}

	executionClaim(
		key: import("./parse.js").ParsedExecutionKey,
	): Promise<ExecutionClaim | undefined> {
		return this.read(() => this.claimInside(executionKeyId(key, this.codec)));
	}

	executionClaimById(id: string): Promise<ExecutionClaim | undefined> {
		return this.read(() => this.claimByIdInside(id));
	}

	capacityGroup(id: string): Promise<CapacityGroup | undefined> {
		return this.read(() => this.capacityInside(id));
	}

	effect(id: string): Promise<Effect | undefined> {
		return this.read(() => this.effectInside(id));
	}

	outbox(effectId: string): Promise<Outbox | undefined> {
		return this.read(() => this.outboxInside(effectId));
	}

	deliveries(effectId: string): Promise<WorkerDelivery[]> {
		return this.read(() =>
			this.db
				.prepare(
					"SELECT body FROM fleet_deliveries WHERE effect_id=? ORDER BY fence",
				)
				.all(effectId)
				.map((row) => this.codec.read(WorkerDeliverySchema, body(row))),
		);
	}

	observationSequence(workerId: string): Promise<number> {
		return this.read(() => {
			const row = this.db
				.prepare(
					"SELECT sequence FROM fleet_observation_watermarks WHERE worker_id=?",
				)
				.get(workerId);
			return row ? z.number().int().parse(row.sequence) : 0;
		});
	}

	events(): Promise<AssignmentEvent[]> {
		return this.read(() =>
			this.db
				.prepare("SELECT body FROM fleet_events ORDER BY seq")
				.all()
				.map((row) => this.codec.read(AssignmentEventSchema, body(row))),
		);
	}
}
