/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unknown-parameters, anti-slop/no-conditional-empty-object-spread -- PostgreSQL row shape is validated before each cast; conformance tests cover transitions */

import { randomUUID } from "node:crypto";
import { clone, create } from "@bufbuild/protobuf";
import type { Pool, PoolClient } from "pg";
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
	type ParsedCapacityGroup,
	type ParsedCiDemand,
	type ParsedControllerIncarnation,
	type ParsedExecutionKey,
	type ParsedExecutionProfile,
	type ParsedObservation,
	type ParsedOfferAdmission,
	type ParsedStartBindingInput,
	type StrictJsonCodec,
	strictJson,
} from "./parse.js";
import {
	type CapacityGroupState,
	type CiDemandState,
	type EffectState,
	type ExecutionClaimState,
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
const NOW_SQL = `to_char(now() at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

function body(row: unknown): string {
	return Body.parse(row).body;
}

export class PostgresStrictFleetStore implements StrictFleetStore {
	private initialization: Promise<void> | undefined;

	constructor(
		private readonly pool: Pool,
		private readonly partition = "default",
		private readonly codec: StrictJsonCodec = strictJson,
	) {
		if (!/^[A-Za-z0-9_-]{1,80}$/.test(partition))
			throw new Error("invalid fleet partition");
	}

	initialize(): Promise<void> {
		this.initialization ??= this.initializeOnce();
		return this.initialization;
	}

	private async initializeOnce(): Promise<void> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			await client.query(
				"SELECT pg_advisory_xact_lock(hashtext('hobo-ci-fleet-schema'))",
			);
			await client.query(
				"CREATE TABLE IF NOT EXISTS hobo_ci_fleet_partitions(id text PRIMARY KEY)",
			);
			await client.query(
				`CREATE TABLE IF NOT EXISTS hobo_ci_fleet_incarnations(
				 partition_id text NOT NULL,id text NOT NULL,current boolean NOT NULL,body text NOT NULL,
				 PRIMARY KEY(partition_id,id))`,
			);
			await client.query(
				`CREATE UNIQUE INDEX IF NOT EXISTS hobo_ci_fleet_one_incarnation
				 ON hobo_ci_fleet_incarnations(partition_id) WHERE current`,
			);
			await client.query(
				`CREATE TABLE IF NOT EXISTS hobo_ci_fleet_profiles(
				 partition_id text NOT NULL,id text NOT NULL,body text NOT NULL,PRIMARY KEY(partition_id,id))`,
			);
			await client.query(
				`CREATE TABLE IF NOT EXISTS hobo_ci_fleet_offers(
				 partition_id text NOT NULL,offer_id text NOT NULL,account_id text NOT NULL,
				 observation_hash text NOT NULL,policy_revision integer NOT NULL,state text NOT NULL,body text NOT NULL,
				 PRIMARY KEY(partition_id,offer_id))`,
			);
			await client.query(
				`CREATE TABLE IF NOT EXISTS hobo_ci_fleet_demands(
				 partition_id text NOT NULL,key text NOT NULL,account_id text NOT NULL,state text NOT NULL,
				 policy_revision integer NOT NULL,required_profile_id text NOT NULL,body text NOT NULL,
				 PRIMARY KEY(partition_id,key))`,
			);
			await client.query(
				`CREATE TABLE IF NOT EXISTS hobo_ci_fleet_demand_deliveries(
				 partition_id text NOT NULL,delivery_id text NOT NULL,demand_key text NOT NULL,
				 PRIMARY KEY(partition_id,delivery_id))`,
			);
			await client.query(
				`CREATE TABLE IF NOT EXISTS hobo_ci_fleet_capacity_groups(
				 partition_id text NOT NULL,id text NOT NULL,account_id text NOT NULL,
				 approved_units integer NOT NULL,reserved_units integer NOT NULL,seq integer NOT NULL,
				 state text NOT NULL,body text NOT NULL,PRIMARY KEY(partition_id,id),
				 CHECK(reserved_units>=0 AND reserved_units<=approved_units))`,
			);
			await client.query(
				`CREATE TABLE IF NOT EXISTS hobo_ci_fleet_runner_slots(
				 partition_id text NOT NULL,id text NOT NULL,account_id text NOT NULL,offer_id text NOT NULL,
				 profile_id text NOT NULL,runner_name text NOT NULL,state text NOT NULL,capacity_group_id text NOT NULL,
				 capacity_cost_units integer NOT NULL,offer_observation_hash text NOT NULL,binding_secret_hash text NOT NULL,
				 incarnation_id text NOT NULL,demand_key text,body text NOT NULL,PRIMARY KEY(partition_id,id),
				 UNIQUE(partition_id,account_id,runner_name))`,
			);
			await client.query(
				`CREATE UNIQUE INDEX IF NOT EXISTS hobo_ci_fleet_one_open_slot_per_demand
				 ON hobo_ci_fleet_runner_slots(partition_id,demand_key)
				 WHERE state IN ('reserved','provisioning','registered','bound')`,
			);
			await client.query(
				`CREATE TABLE IF NOT EXISTS hobo_ci_fleet_execution_claims(
				 partition_id text NOT NULL,id text NOT NULL,key text NOT NULL,runner_slot_id text NOT NULL,
				 state text NOT NULL,start_authorized_at text NOT NULL,body text NOT NULL,PRIMARY KEY(partition_id,id),
				 UNIQUE(partition_id,key),UNIQUE(partition_id,runner_slot_id))`,
			);
			await client.query(
				`CREATE OR REPLACE FUNCTION hobo_ci_fleet_immutable_start_time() RETURNS trigger LANGUAGE plpgsql AS $$
				 BEGIN IF OLD.start_authorized_at<>NEW.start_authorized_at THEN RAISE EXCEPTION 'start authorization time is immutable'; END IF; RETURN NEW; END; $$`,
			);
			await client.query(
				`DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgname='hobo_ci_fleet_start_time_immutable') THEN
				 CREATE TRIGGER hobo_ci_fleet_start_time_immutable BEFORE UPDATE OF start_authorized_at
				 ON hobo_ci_fleet_execution_claims FOR EACH ROW EXECUTE FUNCTION hobo_ci_fleet_immutable_start_time(); END IF; END; $$`,
			);
			await client.query(
				`CREATE TABLE IF NOT EXISTS hobo_ci_fleet_effects(
				 partition_id text NOT NULL,id text NOT NULL,subject_type text NOT NULL,subject_id text NOT NULL,
				 kind text NOT NULL,sequence integer NOT NULL,state text NOT NULL,idempotency_key text NOT NULL,
				 provider_scope text NOT NULL,next_fence integer NOT NULL,body text NOT NULL,PRIMARY KEY(partition_id,id),
				 UNIQUE(partition_id,subject_type,subject_id,kind,sequence),UNIQUE(partition_id,provider_scope,idempotency_key))`,
			);
			await client.query(
				`CREATE TABLE IF NOT EXISTS hobo_ci_fleet_outbox(
				 partition_id text NOT NULL,id text NOT NULL,effect_id text NOT NULL,state text NOT NULL,body text NOT NULL,
				 PRIMARY KEY(partition_id,id),UNIQUE(partition_id,effect_id))`,
			);
			await client.query(
				`CREATE TABLE IF NOT EXISTS hobo_ci_fleet_deliveries(
				 partition_id text NOT NULL,id text NOT NULL,effect_id text NOT NULL,worker_id text NOT NULL,
				 owner_epoch integer NOT NULL,fence integer NOT NULL,expires_at text NOT NULL,state text NOT NULL,body text NOT NULL,
				 PRIMARY KEY(partition_id,id),UNIQUE(partition_id,effect_id,fence))`,
			);
			await client.query(
				`CREATE UNIQUE INDEX IF NOT EXISTS hobo_ci_fleet_one_active_delivery
				 ON hobo_ci_fleet_deliveries(partition_id,effect_id) WHERE state='claimed'`,
			);
			await client.query(
				`CREATE TABLE IF NOT EXISTS hobo_ci_fleet_observations(
				 partition_id text NOT NULL,worker_id text NOT NULL,sequence integer NOT NULL,body text NOT NULL,
				 PRIMARY KEY(partition_id,worker_id,sequence))`,
			);
			await client.query(
				`CREATE TABLE IF NOT EXISTS hobo_ci_fleet_observation_watermarks(
				 partition_id text NOT NULL,worker_id text NOT NULL,account_id text NOT NULL,sequence integer NOT NULL,
				 PRIMARY KEY(partition_id,worker_id))`,
			);
			await client.query(
				`CREATE TABLE IF NOT EXISTS hobo_ci_fleet_capacity_releases(
				 partition_id text NOT NULL,claim_id text NOT NULL,capacity_group_id text NOT NULL,
				 units integer NOT NULL,released_at text NOT NULL,PRIMARY KEY(partition_id,claim_id))`,
			);
			await client.query(
				`CREATE TABLE IF NOT EXISTS hobo_ci_fleet_events(
				 seq bigserial PRIMARY KEY,partition_id text NOT NULL,id text NOT NULL,body text NOT NULL,
				 UNIQUE(partition_id,id))`,
			);
			await client.query(
				"INSERT INTO hobo_ci_fleet_partitions(id) VALUES($1) ON CONFLICT DO NOTHING",
				[this.partition],
			);
			await client.query("COMMIT");
		} catch (error) {
			await client.query("ROLLBACK");
			this.initialization = undefined;
			throw error;
		} finally {
			client.release();
		}
	}

	private async tx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
		await this.initialize();
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			const locked = await client.query(
				"SELECT id FROM hobo_ci_fleet_partitions WHERE id=$1 FOR UPDATE",
				[this.partition],
			);
			if (locked.rowCount !== 1) throw new Error("fleet partition missing");
			const output = await fn(client);
			await client.query("COMMIT");
			return output;
		} catch (error) {
			await client.query("ROLLBACK");
			throw error;
		} finally {
			client.release();
		}
	}

	private async now(client: PoolClient): Promise<string> {
		const result = await client.query(`SELECT ${NOW_SQL} AS now`);
		return Now.parse(result.rows[0]).now;
	}

	private async expiry(client: PoolClient, leaseMs: number): Promise<string> {
		const result = await client.query(
			`SELECT to_char((now()+($1*interval '1 millisecond')) at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS now`,
			[leaseMs],
		);
		return Now.parse(result.rows[0]).now;
	}

	private async event(
		client: PoolClient,
		type: AssignmentEventType,
		at: string,
		accountId: string,
		subjectType: string,
		subjectId: string,
		executionKey?: import("../_generated/fleet_pb.js").ExecutionKey,
		incarnationId?: string,
	): Promise<void> {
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
		await client.query(
			"INSERT INTO hobo_ci_fleet_events(partition_id,id,body) VALUES($1,$2,$3)",
			[this.partition, id, this.codec.write(AssignmentEventSchema, event)],
		);
	}

	private async demandInside(
		client: PoolClient,
		key: string,
		lock = false,
	): Promise<CiDemand | undefined> {
		const result = await client.query(
			`SELECT body FROM hobo_ci_fleet_demands WHERE partition_id=$1 AND key=$2${lock ? " FOR UPDATE" : ""}`,
			[this.partition, key],
		);
		return result.rows[0]
			? this.codec.read(CiDemandSchema, body(result.rows[0]))
			: undefined;
	}

	private async slotInside(
		client: PoolClient,
		id: string,
		lock = false,
	): Promise<RunnerSlot | undefined> {
		const result = await client.query(
			`SELECT body FROM hobo_ci_fleet_runner_slots WHERE partition_id=$1 AND id=$2${lock ? " FOR UPDATE" : ""}`,
			[this.partition, id],
		);
		return result.rows[0]
			? this.codec.read(RunnerSlotSchema, body(result.rows[0]))
			: undefined;
	}

	private async claimInside(
		client: PoolClient,
		key: string,
		lock = false,
	): Promise<ExecutionClaim | undefined> {
		const result = await client.query(
			`SELECT body FROM hobo_ci_fleet_execution_claims WHERE partition_id=$1 AND key=$2${lock ? " FOR UPDATE" : ""}`,
			[this.partition, key],
		);
		return result.rows[0]
			? this.codec.read(ExecutionClaimSchema, body(result.rows[0]))
			: undefined;
	}

	private async claimByIdInside(
		client: PoolClient,
		id: string,
		lock = false,
	): Promise<ExecutionClaim | undefined> {
		const result = await client.query(
			`SELECT body FROM hobo_ci_fleet_execution_claims WHERE partition_id=$1 AND id=$2${lock ? " FOR UPDATE" : ""}`,
			[this.partition, id],
		);
		return result.rows[0]
			? this.codec.read(ExecutionClaimSchema, body(result.rows[0]))
			: undefined;
	}

	private async capacityInside(
		client: PoolClient,
		id: string,
	): Promise<CapacityGroup | undefined> {
		const result = await client.query(
			"SELECT body FROM hobo_ci_fleet_capacity_groups WHERE partition_id=$1 AND id=$2",
			[this.partition, id],
		);
		return result.rows[0]
			? this.codec.read(CapacityGroupSchema, body(result.rows[0]))
			: undefined;
	}

	private async effectInside(
		client: PoolClient,
		id: string,
		lock = false,
	): Promise<Effect | undefined> {
		const result = await client.query(
			`SELECT body FROM hobo_ci_fleet_effects WHERE partition_id=$1 AND id=$2${lock ? " FOR UPDATE" : ""}`,
			[this.partition, id],
		);
		return result.rows[0]
			? this.codec.read(EffectSchema, body(result.rows[0]))
			: undefined;
	}

	private async offerInside(
		client: PoolClient,
		id: string,
	): Promise<OfferAdmission | undefined> {
		const result = await client.query(
			"SELECT body FROM hobo_ci_fleet_offers WHERE partition_id=$1 AND offer_id=$2",
			[this.partition, id],
		);
		return result.rows[0]
			? this.codec.read(OfferAdmissionSchema, body(result.rows[0]))
			: undefined;
	}

	private async profileInside(
		client: PoolClient,
		id: string,
	): Promise<ExecutionProfile | undefined> {
		const result = await client.query(
			"SELECT body FROM hobo_ci_fleet_profiles WHERE partition_id=$1 AND id=$2",
			[this.partition, id],
		);
		return result.rows[0]
			? this.codec.read(ExecutionProfileSchema, body(result.rows[0]))
			: undefined;
	}

	private async outboxInside(
		client: PoolClient,
		effectId: string,
	): Promise<Outbox | undefined> {
		const result = await client.query(
			"SELECT body FROM hobo_ci_fleet_outbox WHERE partition_id=$1 AND effect_id=$2",
			[this.partition, effectId],
		);
		return result.rows[0]
			? this.codec.read(OutboxSchema, body(result.rows[0]))
			: undefined;
	}

	private async currentIncarnationInside(
		client: PoolClient,
	): Promise<ControllerIncarnation | undefined> {
		const result = await client.query(
			"SELECT body FROM hobo_ci_fleet_incarnations WHERE partition_id=$1 AND current",
			[this.partition],
		);
		return result.rows[0]
			? this.codec.read(ControllerIncarnationSchema, body(result.rows[0]))
			: undefined;
	}

	private async saveDemand(
		client: PoolClient,
		demand: CiDemand,
	): Promise<void> {
		await client.query(
			"UPDATE hobo_ci_fleet_demands SET state=$3,body=$4 WHERE partition_id=$1 AND key=$2",
			[
				this.partition,
				executionKeyId(demand.key, this.codec),
				demand.state,
				this.codec.write(CiDemandSchema, demand),
			],
		);
	}

	private async saveSlot(client: PoolClient, slot: RunnerSlot): Promise<void> {
		await client.query(
			"UPDATE hobo_ci_fleet_runner_slots SET state=$3,body=$4 WHERE partition_id=$1 AND id=$2",
			[
				this.partition,
				slot.id,
				slot.state,
				this.codec.write(RunnerSlotSchema, slot),
			],
		);
	}

	private async saveClaim(
		client: PoolClient,
		claim: ExecutionClaim,
	): Promise<void> {
		await client.query(
			"UPDATE hobo_ci_fleet_execution_claims SET state=$3,body=$4 WHERE partition_id=$1 AND id=$2",
			[
				this.partition,
				claim.id,
				claim.state,
				this.codec.write(ExecutionClaimSchema, claim),
			],
		);
	}

	private async saveCapacity(
		client: PoolClient,
		group: CapacityGroup,
	): Promise<void> {
		await client.query(
			`UPDATE hobo_ci_fleet_capacity_groups SET approved_units=$3,reserved_units=$4,seq=$5,state=$6,body=$7
			 WHERE partition_id=$1 AND id=$2`,
			[
				this.partition,
				group.id,
				group.approvedUnits,
				group.reservedUnits,
				group.seq,
				group.state,
				this.codec.write(CapacityGroupSchema, group),
			],
		);
	}

	private async saveEffect(client: PoolClient, effect: Effect): Promise<void> {
		await client.query(
			"UPDATE hobo_ci_fleet_effects SET state=$3,body=$4 WHERE partition_id=$1 AND id=$2",
			[
				this.partition,
				effect.id,
				effect.state,
				this.codec.write(EffectSchema, effect),
			],
		);
	}

	private async saveOutbox(client: PoolClient, outbox: Outbox): Promise<void> {
		await client.query(
			"UPDATE hobo_ci_fleet_outbox SET state=$3,body=$4 WHERE partition_id=$1 AND effect_id=$2",
			[
				this.partition,
				outbox.effectId,
				outbox.state,
				this.codec.write(OutboxSchema, outbox),
			],
		);
	}

	createIncarnation(incarnation: ParsedControllerIncarnation): Promise<void> {
		return this.tx(async (client) => {
			await client.query(
				"UPDATE hobo_ci_fleet_incarnations SET current=false WHERE partition_id=$1 AND current",
				[this.partition],
			);
			await client.query(
				"INSERT INTO hobo_ci_fleet_incarnations(partition_id,id,current,body) VALUES($1,$2,true,$3)",
				[
					this.partition,
					incarnation.id,
					this.codec.write(ControllerIncarnationSchema, incarnation),
				],
			);
			await this.event(
				client,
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
		return this.tx((client) => this.currentIncarnationInside(client));
	}

	putExecutionProfile(profile: ParsedExecutionProfile): Promise<void> {
		return this.tx(async (client) => {
			const existing = await this.profileInside(client, profile.id);
			if (
				existing &&
				this.codec.write(ExecutionProfileSchema, existing) !==
					this.codec.write(ExecutionProfileSchema, profile)
			)
				rejectFleet(
					AssignmentRejectionCode.FLEET_REJECTION_CODE_PROFILE_INCOMPATIBLE,
					"execution profile definitions are immutable",
				);
			await client.query(
				"INSERT INTO hobo_ci_fleet_profiles(partition_id,id,body) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
				[
					this.partition,
					profile.id,
					this.codec.write(ExecutionProfileSchema, profile),
				],
			);
		});
	}

	putOfferAdmission(offer: ParsedOfferAdmission): Promise<void> {
		return this.tx(async (client) => {
			await client.query(
				`INSERT INTO hobo_ci_fleet_offers(partition_id,offer_id,account_id,observation_hash,policy_revision,state,body)
				 VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(partition_id,offer_id) DO UPDATE SET
				 observation_hash=EXCLUDED.observation_hash,policy_revision=EXCLUDED.policy_revision,state=EXCLUDED.state,body=EXCLUDED.body`,
				[
					this.partition,
					offer.offerId,
					offer.accountId,
					offer.observationHash,
					offer.policyRevision,
					offer.state,
					this.codec.write(OfferAdmissionSchema, offer),
				],
			);
		});
	}

	putCapacityGroup(group: ParsedCapacityGroup): Promise<CapacityGroup> {
		return this.tx(async (client) => {
			const existing = await this.capacityInside(client, group.id);
			if (!existing) {
				if (group.seq !== 0)
					rejectFleet(
						AssignmentRejectionCode.FLEET_REJECTION_CODE_CAPACITY_CONFLICT,
						"new capacity sequence must be zero",
					);
				await client.query(
					`INSERT INTO hobo_ci_fleet_capacity_groups(partition_id,id,account_id,approved_units,reserved_units,seq,state,body)
					 VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
					[
						this.partition,
						group.id,
						group.accountId,
						group.approvedUnits,
						group.reservedUnits,
						group.seq,
						group.state,
						this.codec.write(CapacityGroupSchema, group),
					],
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
				existing.state as CapacityGroupState,
				group.state as CapacityGroupState,
			);
			const updated = clone(CapacityGroupSchema, group);
			updated.seq += 1;
			const changed = await client.query(
				`UPDATE hobo_ci_fleet_capacity_groups SET approved_units=$3,seq=seq+1,state=$4,body=$5
				 WHERE partition_id=$1 AND id=$2 AND seq=$6 AND reserved_units=$7`,
				[
					this.partition,
					group.id,
					updated.approvedUnits,
					updated.state,
					this.codec.write(CapacityGroupSchema, updated),
					group.seq,
					group.reservedUnits,
				],
			);
			if (changed.rowCount !== 1)
				rejectFleet(
					AssignmentRejectionCode.FLEET_REJECTION_CODE_CAPACITY_CONFLICT,
					"capacity group update conflict",
				);
			if (updated.state === "quarantined")
				await this.event(
					client,
					AssignmentEventType.FLEET_EVENT_TYPE_CAPACITY_QUARANTINED,
					await this.now(client),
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
		return this.tx(async (client) => {
			const key = executionKeyId(demand.key, this.codec);
			for (const deliveryId of demand.sourceDeliveryIds) {
				const result = await client.query(
					"SELECT demand_key FROM hobo_ci_fleet_demand_deliveries WHERE partition_id=$1 AND delivery_id=$2",
					[this.partition, deliveryId],
				);
				if (
					result.rows[0] &&
					z.string().parse(result.rows[0].demand_key) !== key
				)
					rejectFleet(
						AssignmentRejectionCode.FLEET_REJECTION_CODE_DEMAND_CONFLICT,
						"source delivery belongs to another demand",
					);
			}
			const existing = await this.demandInside(client, key, true);
			if (!existing) {
				await client.query(
					`INSERT INTO hobo_ci_fleet_demands(partition_id,key,account_id,state,policy_revision,required_profile_id,body)
					 VALUES($1,$2,$3,$4,$5,$6,$7)`,
					[
						this.partition,
						key,
						executionAccountId(demand.key),
						demand.state,
						demand.policyRevision,
						demand.requiredProfileId,
						this.codec.write(CiDemandSchema, demand),
					],
				);
				for (const deliveryId of demand.sourceDeliveryIds)
					await client.query(
						"INSERT INTO hobo_ci_fleet_demand_deliveries(partition_id,delivery_id,demand_key) VALUES($1,$2,$3)",
						[this.partition, deliveryId, key],
					);
				await this.event(
					client,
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
				await client.query(
					"INSERT INTO hobo_ci_fleet_demand_deliveries(partition_id,delivery_id,demand_key) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
					[this.partition, deliveryId, key],
				);
			await this.saveDemand(client, updated);
			await this.event(
				client,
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
		return this.tx(async (client) => {
			checkReservationRevision(input);
			const key = executionKeyId(input.demandKey, this.codec);
			const demand = await this.demandInside(client, key, true);
			requireFleetRecord(demand, "demand");
			const current = await this.currentIncarnationInside(client);
			checkAdmission(input, demand, current);
			if (
				!["observed", "eligible"].includes(demand.state) ||
				(await this.claimInside(client, key))
			)
				rejectFleet(
					AssignmentRejectionCode.FLEET_REJECTION_CODE_DEMAND_CONFLICT,
					"demand is not available for admission",
				);
			const offer = await this.offerInside(client, input.slot.offerId);
			checkOffer(input, offer);
			const profile = await this.profileInside(client, input.slot.profileId);
			checkReservationPlan(input, profile);
			const group = await this.capacityInside(
				client,
				input.slot.capacityGroupId,
			);
			checkGroup(input, group);
			const openSlot = await client.query(
				`SELECT id FROM hobo_ci_fleet_runner_slots
				 WHERE partition_id=$1 AND demand_key=$2 AND state IN ('reserved','provisioning','registered','bound') FOR UPDATE`,
				[this.partition, key],
			);
			if ((openSlot.rowCount ?? 0) > 0)
				rejectFleet(
					AssignmentRejectionCode.FLEET_REJECTION_CODE_DEMAND_CONFLICT,
					"demand already has an open capacity reservation",
				);
			const reserved = await client.query(
				`UPDATE hobo_ci_fleet_capacity_groups SET reserved_units=reserved_units+$3,seq=seq+1
				 WHERE partition_id=$1 AND id=$2 AND seq=$4 AND state='active' AND reserved_units+$3<=approved_units`,
				[
					this.partition,
					group.id,
					input.slot.capacityCostUnits,
					input.expectedCapacitySeq,
				],
			);
			if (reserved.rowCount !== 1) {
				const latest = await this.capacityInside(client, group.id);
				rejectReservation(input, latest);
			}
			const at = await this.now(client);
			const { slot, effect, outbox } = reservationRecords(input, at);
			await client.query(
				`INSERT INTO hobo_ci_fleet_runner_slots(partition_id,id,account_id,offer_id,profile_id,runner_name,state,
				 capacity_group_id,capacity_cost_units,offer_observation_hash,binding_secret_hash,incarnation_id,demand_key,body)
				 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
				[
					this.partition,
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
				],
			);
			await client.query(
				`INSERT INTO hobo_ci_fleet_effects(partition_id,id,subject_type,subject_id,kind,sequence,state,
				 idempotency_key,provider_scope,next_fence,body) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,0,$10)`,
				[
					this.partition,
					effect.id,
					effect.subjectType,
					effect.subjectId,
					effect.kind,
					effect.sequence,
					effect.state,
					effect.idempotencyKey,
					effect.providerScope,
					this.codec.write(EffectSchema, effect),
				],
			);
			await client.query(
				"INSERT INTO hobo_ci_fleet_outbox(partition_id,id,effect_id,state,body) VALUES($1,$2,$3,$4,$5)",
				[
					this.partition,
					outbox.id,
					outbox.effectId,
					outbox.state,
					this.codec.write(OutboxSchema, outbox),
				],
			);
			const updatedGroup = clone(CapacityGroupSchema, group);
			updatedGroup.reservedUnits += slot.capacityCostUnits;
			updatedGroup.seq += 1;
			await this.saveCapacity(client, updatedGroup);
			const updatedDemand = clone(CiDemandSchema, demand);
			transitionCiDemand(demand.state as CiDemandState, "eligible");
			updatedDemand.state = "eligible";
			await this.saveDemand(client, updatedDemand);
			await this.event(
				client,
				AssignmentEventType.FLEET_EVENT_TYPE_CAPACITY_RESERVED,
				at,
				slot.accountId,
				"runner-slot",
				slot.id,
				input.demandKey,
				current.id,
			);
			await this.event(
				client,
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

	transitionRunnerSlot(
		id: string,
		expected: RunnerSlotState,
		next: RunnerSlotState,
		externalRunnerId?: string,
	): Promise<RunnerSlot> {
		return this.tx(async (client) => {
			const slot = await this.slotInside(client, id, true);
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
				const claim = await client.query(
					"SELECT key FROM hobo_ci_fleet_execution_claims WHERE partition_id=$1 AND runner_slot_id=$2",
					[this.partition, slot.id],
				);
				if ((claim.rowCount ?? 0) === 0) {
					const changed = await client.query(
						`UPDATE hobo_ci_fleet_capacity_groups SET reserved_units=reserved_units-$3,seq=seq+1
						 WHERE partition_id=$1 AND id=$2 AND reserved_units>=$3`,
						[this.partition, slot.capacityGroupId, slot.capacityCostUnits],
					);
					if (changed.rowCount !== 1)
						rejectFleet(
							AssignmentRejectionCode.FLEET_REJECTION_CODE_CAPACITY_CONFLICT,
							"capacity release would make reserved units negative",
						);
					const currentGroup = await this.capacityInside(
						client,
						slot.capacityGroupId,
					);
					if (currentGroup) {
						const group = clone(CapacityGroupSchema, currentGroup);
						group.reservedUnits -= slot.capacityCostUnits;
						group.seq += 1;
						await this.saveCapacity(client, group);
					}
				}
			}
			slot.state = next;
			if (externalRunnerId !== undefined)
				slot.externalRunnerId = externalRunnerId;
			await this.saveSlot(client, slot);
			await this.event(
				client,
				AssignmentEventType.FLEET_EVENT_TYPE_RUNNER_SLOT_TRANSITIONED,
				await this.now(client),
				slot.accountId,
				"runner-slot",
				slot.id,
				undefined,
				slot.incarnationId,
			);
			return slot;
		});
	}

	private async assertEffectIncarnationCurrent(
		client: PoolClient,
		effect: Effect,
	): Promise<void> {
		const slot =
			effect.subjectType === "runner-slot"
				? await this.slotInside(client, effect.subjectId)
				: effect.subjectType === "execution-claim"
					? await (async () => {
							const claim = await this.claimByIdInside(
								client,
								effect.subjectId,
							);
							return claim
								? this.slotInside(client, claim.runnerSlotId)
								: undefined;
						})()
					: undefined;
		if (!slot) return;
		const current = await this.currentIncarnationInside(client);
		if (!current || slot.incarnationId !== current.id)
			rejectFleet(
				AssignmentRejectionCode.FLEET_REJECTION_CODE_INCARNATION_STALE,
				"effect belongs to a stale controller incarnation",
			);
	}

	claimEffect(input: EffectClaimInput): Promise<WorkerDelivery> {
		leaseDuration(input.leaseMs);
		positiveInteger(input.ownerEpoch, "owner epoch");
		return this.tx(async (client) => {
			const effect = await this.effectInside(client, input.effectId, true);
			requireFleetRecord(effect, "effect");
			await this.assertEffectIncarnationCurrent(client, effect);
			const now = await this.now(client);
			const activeResult = await client.query(
				"SELECT body FROM hobo_ci_fleet_deliveries WHERE partition_id=$1 AND effect_id=$2 AND state='claimed' FOR UPDATE",
				[this.partition, effect.id],
			);
			if (activeResult.rows[0]) {
				const active = this.codec.read(
					WorkerDeliverySchema,
					body(activeResult.rows[0]),
				);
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
				await client.query(
					"UPDATE hobo_ci_fleet_deliveries SET state='expired',body=$3 WHERE partition_id=$1 AND id=$2 AND state='claimed'",
					[
						this.partition,
						active.id,
						this.codec.write(WorkerDeliverySchema, active),
					],
				);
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
			const fenceResult = await client.query<{ next_fence: number }>(
				"SELECT next_fence FROM hobo_ci_fleet_effects WHERE partition_id=$1 AND id=$2",
				[this.partition, effect.id],
			);
			const fence =
				z.number().int().nonnegative().parse(fenceResult.rows[0]?.next_fence) +
				1;
			const delivery = create(WorkerDeliverySchema, {
				id: randomUUID(),
				effectId: effect.id,
				workerId: input.workerId,
				ownerEpoch: input.ownerEpoch,
				fence,
				expiresAt: await this.expiry(client, input.leaseMs),
				state: "claimed",
			});
			await client.query(
				`INSERT INTO hobo_ci_fleet_deliveries(partition_id,id,effect_id,worker_id,owner_epoch,fence,expires_at,state,body)
				 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
				[
					this.partition,
					delivery.id,
					delivery.effectId,
					delivery.workerId,
					delivery.ownerEpoch,
					delivery.fence,
					delivery.expiresAt,
					delivery.state,
					this.codec.write(WorkerDeliverySchema, delivery),
				],
			);
			await client.query(
				"UPDATE hobo_ci_fleet_effects SET next_fence=$3 WHERE partition_id=$1 AND id=$2",
				[this.partition, effect.id, fence],
			);
			const outbox = await this.outboxInside(client, effect.id);
			if (outbox) {
				outbox.state = "claimed";
				await this.saveOutbox(client, outbox);
			}
			const slot = await this.slotInside(client, effect.subjectId);
			await this.event(
				client,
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

	private async fenceInside(
		client: PoolClient,
		input: EffectFenceInput,
	): Promise<WorkerDelivery> {
		const result = await client.query(
			`SELECT body FROM hobo_ci_fleet_deliveries WHERE partition_id=$1 AND effect_id=$2 AND worker_id=$3
			 AND owner_epoch=$4 AND fence=$5 AND state='claimed' FOR UPDATE`,
			[
				this.partition,
				input.effectId,
				input.workerId,
				input.ownerEpoch,
				input.fence,
			],
		);
		if (!result.rows[0])
			rejectFleet(
				AssignmentRejectionCode.FLEET_REJECTION_CODE_STALE_DELIVERY_FENCE,
				"worker, owner epoch or fence is stale",
			);
		const delivery = this.codec.read(
			WorkerDeliverySchema,
			body(result.rows[0]),
		);
		if (delivery.expiresAt <= (await this.now(client)))
			rejectFleet(
				AssignmentRejectionCode.FLEET_REJECTION_CODE_STALE_DELIVERY_FENCE,
				"delivery lease expired",
			);
		return delivery;
	}

	renewEffectDelivery(
		input: EffectFenceInput & { leaseMs: number },
	): Promise<WorkerDelivery> {
		leaseDuration(input.leaseMs);
		return this.tx(async (client) => {
			const delivery = await this.fenceInside(client, input);
			delivery.expiresAt = await this.expiry(client, input.leaseMs);
			const changed = await client.query(
				`UPDATE hobo_ci_fleet_deliveries SET expires_at=$6,body=$7 WHERE partition_id=$1 AND id=$2
				 AND effect_id=$3 AND worker_id=$4 AND owner_epoch=$5 AND fence=$8 AND state='claimed'`,
				[
					this.partition,
					delivery.id,
					input.effectId,
					input.workerId,
					input.ownerEpoch,
					delivery.expiresAt,
					this.codec.write(WorkerDeliverySchema, delivery),
					input.fence,
				],
			);
			if (changed.rowCount !== 1)
				rejectFleet(
					AssignmentRejectionCode.FLEET_REJECTION_CODE_STALE_DELIVERY_FENCE,
					"delivery renewal fence changed",
				);
			return delivery;
		});
	}

	markEffectDispatching(input: EffectFenceInput): Promise<Effect> {
		return this.tx(async (client) => {
			await this.fenceInside(client, input);
			const effect = await this.effectInside(client, input.effectId, true);
			requireFleetRecord(effect, "effect");
			await this.assertEffectIncarnationCurrent(client, effect);
			transitionEffect(effect.state as EffectState, "dispatching");
			effect.state = "dispatching";
			await this.saveEffect(client, effect);
			const slot = await this.slotInside(client, effect.subjectId);
			await this.event(
				client,
				AssignmentEventType.FLEET_EVENT_TYPE_EFFECT_DISPATCHING,
				await this.now(client),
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
		return this.tx(async (client) => {
			const delivery = await this.fenceInside(client, input);
			const effect = await this.effectInside(client, input.effectId, true);
			requireFleetRecord(effect, "effect");
			await this.assertEffectIncarnationCurrent(client, effect);
			const nextEffect =
				input.outcome === "confirmed"
					? "confirmed"
					: input.outcome === "uncertain"
						? "uncertain"
						: "planned";
			transitionEffect(effect.state as EffectState, nextEffect);
			effect.state = nextEffect;
			delivery.state =
				input.outcome === "pre-mutation-refusal" ? "superseded" : "acked";
			await this.saveEffect(client, effect);
			await client.query(
				"UPDATE hobo_ci_fleet_deliveries SET state=$3,body=$4 WHERE partition_id=$1 AND id=$2",
				[
					this.partition,
					delivery.id,
					delivery.state,
					this.codec.write(WorkerDeliverySchema, delivery),
				],
			);
			const outbox = await this.outboxInside(client, effect.id);
			if (outbox) {
				outbox.state =
					nextEffect === "confirmed"
						? "done"
						: nextEffect === "uncertain"
							? "uncertain"
							: "pending";
				await this.saveOutbox(client, outbox);
			}
			const slot = await this.slotInside(client, effect.subjectId);
			await this.event(
				client,
				nextEffect === "confirmed"
					? AssignmentEventType.FLEET_EVENT_TYPE_EFFECT_CONFIRMED
					: nextEffect === "uncertain"
						? AssignmentEventType.FLEET_EVENT_TYPE_EFFECT_UNCERTAIN
						: AssignmentEventType.FLEET_EVENT_TYPE_EFFECT_PLANNED,
				await this.now(client),
				slot?.accountId ?? "system",
				"effect",
				effect.id,
				undefined,
				slot?.incarnationId,
			);
			return effect;
		});
	}

	private async verifyStart(
		client: PoolClient,
		slot: RunnerSlot,
		demand: CiDemand,
		input: ParsedStartBindingInput,
	): Promise<void> {
		const current = await this.currentIncarnationInside(client);
		checkAssignment(input, slot, demand, current);
		const offer = await this.offerInside(client, slot.offerId);
		if (offer?.state !== "active")
			rejectFleet(
				AssignmentRejectionCode.FLEET_REJECTION_CODE_OFFER_REVOKED,
				"Offer is revoked",
			);
		const group = await this.capacityInside(client, slot.capacityGroupId);
		checkStartGroup(group);
		const profile = await this.profileInside(client, slot.profileId);
		if (profile?.guarantee !== "start-fenced")
			rejectFleet(
				AssignmentRejectionCode.FLEET_REJECTION_CODE_GUARANTEE_REQUIRED,
				"start binding requires a start-fenced profile",
			);
	}

	bindStart(
		input: ParsedStartBindingInput,
	): Promise<{ claim: ExecutionClaim; idempotent: boolean }> {
		return this.tx(async (client) => {
			const slot = await this.slotInside(client, input.slotId, true);
			requireFleetRecord(slot, "runner slot");
			const key = executionKeyId(input.key, this.codec);
			const existing = await this.claimInside(client, key, true);
			if (existing) {
				checkExistingClaim(existing, input, slot);
				const demand = await this.demandInside(client, key, true);
				requireFleetRecord(demand, "actual demand");
				await this.verifyStart(client, slot, demand, input);
				if (existing.profileId !== input.assignment.profileId)
					rejectFleet(
						AssignmentRejectionCode.FLEET_REJECTION_CODE_ASSIGNMENT_MISMATCH,
						"verified assignment does not match the original binding",
					);
				return { claim: existing, idempotent: true };
			}
			if (await this.claimByIdInside(client, input.claimId))
				rejectFleet(
					AssignmentRejectionCode.FLEET_REJECTION_CODE_EXECUTION_ALREADY_CLAIMED,
					"claim id is already used by another execution",
				);
			const demand = await this.demandInside(client, key, true);
			requireFleetRecord(demand, "actual demand");
			await this.verifyStart(client, slot, demand, input);
			checkUnboundSlot(slot);
			const slotClaim = await client.query(
				"SELECT key FROM hobo_ci_fleet_execution_claims WHERE partition_id=$1 AND runner_slot_id=$2",
				[this.partition, slot.id],
			);
			if (slotClaim.rowCount)
				rejectFleet(
					AssignmentRejectionCode.FLEET_REJECTION_CODE_SLOT_ALREADY_BOUND,
					"runner slot already has an execution claim",
				);
			const at = await this.now(client);
			const claim = authorizedClaim(input, slot, at);
			await client.query(
				`INSERT INTO hobo_ci_fleet_execution_claims(partition_id,id,key,runner_slot_id,state,start_authorized_at,body)
				 VALUES($1,$2,$3,$4,$5,$6,$7)`,
				[
					this.partition,
					claim.id,
					key,
					slot.id,
					claim.state,
					at,
					this.codec.write(ExecutionClaimSchema, claim),
				],
			);
			transitionRunnerSlot("registered", "bound");
			slot.state = "bound";
			await this.saveSlot(client, slot);
			transitionCiDemand(demand.state as CiDemandState, "satisfied");
			demand.state = "satisfied";
			await this.saveDemand(client, demand);
			await this.event(
				client,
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
		return this.tx(async (client) => {
			const claim = await this.claimByIdInside(client, input.claimId, true);
			const key = executionKeyId(input.key, this.codec);
			if (
				claim?.state !== "start-authorized" ||
				claim.runnerSlotId !== input.slotId ||
				executionKeyId(claim.key, this.codec) !== key
			)
				return false;
			const slot = await this.slotInside(client, input.slotId, true);
			if (slot?.state !== "bound") return false;
			const removed = await client.query(
				"DELETE FROM hobo_ci_fleet_execution_claims WHERE partition_id=$1 AND id=$2 AND state='start-authorized'",
				[this.partition, input.claimId],
			);
			if (removed.rowCount !== 1) return false;
			slot.state = "registered";
			await this.saveSlot(client, slot);
			const demand = await this.demandInside(client, key, true);
			if (demand?.state === "satisfied") {
				const restored = clone(CiDemandSchema, demand);
				restored.state = "eligible";
				await this.saveDemand(client, restored);
			}
			const events = await client.query(
				"SELECT id, body FROM hobo_ci_fleet_events WHERE partition_id=$1",
				[this.partition],
			);
			for (const row of events.rows) {
				const parsed = z
					.object({ id: z.string(), body: z.string() })
					.parse(row);
				const event = this.codec.read(AssignmentEventSchema, parsed.body);
				if (
					event.type ===
						AssignmentEventType.FLEET_EVENT_TYPE_EXECUTION_START_AUTHORIZED &&
					event.subjectId === claim.id
				)
					await client.query(
						"DELETE FROM hobo_ci_fleet_events WHERE partition_id=$1 AND id=$2",
						[this.partition, parsed.id],
					);
			}
			return true;
		});
	}

	completeExecution(input: CompleteExecutionInput): Promise<{
		claim: ExecutionClaim;
		settled: boolean;
		capacityReleased: boolean;
	}> {
		return this.tx(async (client) => {
			const initial = await this.claimByIdInside(client, input.claimId);
			requireFleetRecord(initial, "execution claim");
			const slot = await this.slotInside(client, initial.runnerSlotId, true);
			requireFleetRecord(slot, "claimed runner slot");
			const claim = await this.claimByIdInside(client, input.claimId, true);
			requireFleetRecord(claim, "execution claim");
			const terminal = checkSettlement(claim, input);
			let settled = false;
			if (!terminal || claim.state === "uncertain") {
				transitionExecutionClaim(
					claim.state as ExecutionClaimState,
					input.state,
				);
				claim.state = input.state;
				if (input.actualStartedAt)
					claim.actualStartedAt = input.actualStartedAt;
				claim.terminalAt = ["completed", "failed", "cancelled"].includes(
					input.state,
				)
					? await this.now(client)
					: claim.terminalAt;
				await this.saveClaim(client, claim);
				if (slot.state === "bound") {
					transitionRunnerSlot("bound", "draining");
					slot.state = "draining";
					await this.saveSlot(client, slot);
				}
				settled = true;
				const eventType = {
					completed: AssignmentEventType.FLEET_EVENT_TYPE_EXECUTION_COMPLETED,
					failed: AssignmentEventType.FLEET_EVENT_TYPE_EXECUTION_FAILED,
					cancelled: AssignmentEventType.FLEET_EVENT_TYPE_EXECUTION_CANCELLED,
					uncertain: AssignmentEventType.FLEET_EVENT_TYPE_EXECUTION_UNCERTAIN,
				}[input.state];
				await this.event(
					client,
					eventType,
					await this.now(client),
					slot.accountId,
					"execution-claim",
					claim.id,
					claim.key,
					claim.incarnationId,
				);
			}
			let capacityReleased = false;
			if (input.teardownConfirmed) {
				const inserted = await client.query(
					`INSERT INTO hobo_ci_fleet_capacity_releases(partition_id,claim_id,capacity_group_id,units,released_at)
					 VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
					[
						this.partition,
						claim.id,
						slot.capacityGroupId,
						slot.capacityCostUnits,
						await this.now(client),
					],
				);
				if (inserted.rowCount === 1) {
					const changed = await client.query(
						`UPDATE hobo_ci_fleet_capacity_groups SET reserved_units=reserved_units-$3,seq=seq+1
						 WHERE partition_id=$1 AND id=$2 AND reserved_units>=$3`,
						[this.partition, slot.capacityGroupId, slot.capacityCostUnits],
					);
					if (changed.rowCount !== 1)
						rejectFleet(
							AssignmentRejectionCode.FLEET_REJECTION_CODE_CAPACITY_CONFLICT,
							"capacity release would make reserved units negative",
						);
					const currentGroup = await this.capacityInside(
						client,
						slot.capacityGroupId,
					);
					requireFleetRecord(currentGroup, "capacity group");
					const group = clone(CapacityGroupSchema, currentGroup);
					group.reservedUnits -= slot.capacityCostUnits;
					group.seq += 1;
					await this.saveCapacity(client, group);
					transitionRunnerSlot(slot.state as RunnerSlotState, "released");
					slot.state = "released";
					await this.saveSlot(client, slot);
					capacityReleased = true;
					await this.event(
						client,
						AssignmentEventType.FLEET_EVENT_TYPE_CAPACITY_RELEASED,
						await this.now(client),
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
		return this.tx(async (client) => {
			const result = await client.query(
				"SELECT account_id,sequence FROM hobo_ci_fleet_observation_watermarks WHERE partition_id=$1 AND worker_id=$2 FOR UPDATE",
				[this.partition, observation.workerId],
			);
			if (result.rows[0]) {
				const current = z
					.object({ account_id: z.string(), sequence: z.number().int() })
					.parse(result.rows[0]);
				if (
					current.account_id !== observation.accountId ||
					observation.sequence <= current.sequence
				)
					rejectFleet(
						AssignmentRejectionCode.FLEET_REJECTION_CODE_OBSERVATION_SEQUENCE_REGRESSED,
						"worker observation sequence regressed or account changed",
					);
			}
			await client.query(
				"INSERT INTO hobo_ci_fleet_observations(partition_id,worker_id,sequence,body) VALUES($1,$2,$3,$4)",
				[
					this.partition,
					observation.workerId,
					observation.sequence,
					this.codec.write(WorkerObservationSchema, observation),
				],
			);
			await client.query(
				`INSERT INTO hobo_ci_fleet_observation_watermarks(partition_id,worker_id,account_id,sequence) VALUES($1,$2,$3,$4)
				 ON CONFLICT(partition_id,worker_id) DO UPDATE SET sequence=EXCLUDED.sequence`,
				[
					this.partition,
					observation.workerId,
					observation.accountId,
					observation.sequence,
				],
			);
			await this.event(
				client,
				AssignmentEventType.FLEET_EVENT_TYPE_OBSERVATION_ACCEPTED,
				observation.observedAt,
				observation.accountId,
				"worker",
				observation.workerId,
			);
		});
	}

	demand(key: ParsedExecutionKey): Promise<CiDemand | undefined> {
		return this.tx((client) =>
			this.demandInside(client, executionKeyId(key, this.codec)),
		);
	}

	runnerSlot(id: string): Promise<RunnerSlot | undefined> {
		return this.tx((client) => this.slotInside(client, id));
	}

	executionClaim(key: ParsedExecutionKey): Promise<ExecutionClaim | undefined> {
		return this.tx((client) =>
			this.claimInside(client, executionKeyId(key, this.codec)),
		);
	}

	executionClaimById(id: string): Promise<ExecutionClaim | undefined> {
		return this.tx((client) => this.claimByIdInside(client, id));
	}

	capacityGroup(id: string): Promise<CapacityGroup | undefined> {
		return this.tx((client) => this.capacityInside(client, id));
	}

	effect(id: string): Promise<Effect | undefined> {
		return this.tx((client) => this.effectInside(client, id));
	}

	outbox(effectId: string): Promise<Outbox | undefined> {
		return this.tx((client) => this.outboxInside(client, effectId));
	}

	deliveries(effectId: string): Promise<WorkerDelivery[]> {
		return this.tx(async (client) => {
			const result = await client.query(
				"SELECT body FROM hobo_ci_fleet_deliveries WHERE partition_id=$1 AND effect_id=$2 ORDER BY fence",
				[this.partition, effectId],
			);
			return result.rows.map((row) =>
				this.codec.read(WorkerDeliverySchema, body(row)),
			);
		});
	}

	observationSequence(workerId: string): Promise<number> {
		return this.tx(async (client) => {
			const result = await client.query(
				"SELECT sequence FROM hobo_ci_fleet_observation_watermarks WHERE partition_id=$1 AND worker_id=$2",
				[this.partition, workerId],
			);
			return result.rows[0]
				? z.number().int().parse(result.rows[0].sequence)
				: 0;
		});
	}

	events(): Promise<AssignmentEvent[]> {
		return this.tx(async (client) => {
			const result = await client.query(
				"SELECT body FROM hobo_ci_fleet_events WHERE partition_id=$1 ORDER BY seq",
				[this.partition],
			);
			return result.rows.map((row) =>
				this.codec.read(AssignmentEventSchema, body(row)),
			);
		});
	}
}
