/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion */
import {
	type AppendOptions,
	type AppendResult,
	CheckpointRegressionError,
	type DurableCommitRequest,
	type DurableCommitResult,
	type DurableEventStore,
	type EventEnvelope,
	type EventInput,
	type EventPosition,
	type FenceToken,
	type JsonObject,
	OptimisticSequenceConflictError,
	type PartitionId,
	type PositionedEvent,
	type ReadAllOptions,
	type SnapshotRecord,
	StaleFenceError,
	type StreamFilter,
	type SubscriptionCheckpoint,
	type SubscriptionId,
	type SubscriptionLease,
} from "@hobo/core";
import type { CampId, ReconcilerId } from "../src/ports.js";
export const T0 = Date.parse("2026-11-12T00:00:00.000Z");
export const TENANT = "acme";

export type Clock = {
	ms: number;
	now: () => number;
	advance: (ms: number) => void;
};

export function createClock(start = T0): Clock {
	const clock: Clock = {
		ms: start,
		now: () => clock.ms,
		advance: (ms) => {
			clock.ms += ms;
		},
	};
	return clock;
}

export const asCamp = (id: string): CampId => id as CampId;
export const asReconciler = (id: string): ReconcilerId => id as ReconcilerId;

export type FakeStore = DurableEventStore & {
	readonly log: readonly PositionedEvent[];
	appends: number;
	beforeAppend?:
		| ((
				streamId: string,
				events: readonly EventInput[],
		  ) => void | Promise<void>)
		| undefined;
};

type Lease = { holderId: string; fence: bigint; expiresAtMs: number };

export function createJournal(
	clock: Clock,
	consumer: "feed" | "reconcile",
): FakeStore {
	const log: PositionedEvent[] = [];
	const byStream = new Map<string, PositionedEvent[]>();
	const byKey = new Map<string, Map<string, EventEnvelope>>();
	const heads = new Map<string, { revision: number; ownerEpoch: bigint }>();
	const handlers = new Set<{
		filter: StreamFilter;
		handler: (event: EventEnvelope) => void | Promise<void>;
	}>();
	const leases = new Map<string, Lease>();
	const checkpoints = new Map<string, SubscriptionCheckpoint>();
	let position = 0n;
	let ids = 0;
	const key = (s: string, p: string) => `${s}\u0000${p}`;
	const iso = (ms: number) => new Date(ms).toISOString();

	const store: FakeStore = {
		log,
		appends: 0,
		async append(
			streamId: string,
			events: EventInput[],
			opts: AppendOptions,
		): Promise<AppendResult> {
			store.appends += 1;
			if (store.beforeAppend) await store.beforeAppend(streamId, events);
			const deduped: EventEnvelope[] = [];
			const pending: EventInput[] = [];
			const seen = new Set<string>();
			for (const input of events) {
				const k = idempotencyKeyOf(input.meta);
				const existing =
					k === undefined ? undefined : byKey.get(streamId)?.get(k);
				if (existing) deduped.push(existing);
				else if (consumer === "feed" && k !== undefined && seen.has(k))
					continue;
				else {
					if (k !== undefined) seen.add(k);
					pending.push(input);
				}
			}
			const head = heads.get(streamId) ?? { revision: 0, ownerEpoch: 0n };
			let nextEpoch = head.ownerEpoch;
			if (head.ownerEpoch > 0n) {
				if (opts.fenceToken === undefined)
					throw new StaleFenceError(streamId, 0n, head.ownerEpoch);
				if (opts.fenceToken < head.ownerEpoch)
					throw new StaleFenceError(streamId, opts.fenceToken, head.ownerEpoch);
				nextEpoch = opts.fenceToken;
			} else if (opts.fenceToken !== undefined && opts.fenceToken > 0n)
				nextEpoch = opts.fenceToken;
			if (pending.length === 0) return { streamId, appended: [], deduped };
			if (head.revision !== opts.expectedSeq)
				throw new OptimisticSequenceConflictError(
					streamId,
					opts.expectedSeq,
					head.revision,
				);
			const appended: EventEnvelope[] = [];
			let first: EventPosition | undefined;
			let last: EventPosition | undefined;
			let seq = head.revision;
			const list = byStream.get(streamId) ?? [];
			byStream.set(streamId, list);
			for (const input of pending) {
				seq += 1;
				position += 1n;
				ids += 1;
				const envelope: EventEnvelope = {
					id: `evt-${ids}`,
					type: input.type,
					v: input.v ?? 1,
					streamId,
					seq,
					ts: iso(clock.now()),
					actor: opts.actor,
					tenant: opts.tenant,
					data: structuredClone(input.data ?? {}),
				};
				if (input.meta !== undefined) envelope.meta = input.meta;
				const at = position as EventPosition;
				const entry = { position: at, event: envelope };
				log.push(entry);
				list.push(entry);
				const k = idempotencyKeyOf(input.meta);
				if (k !== undefined) {
					const keys = byKey.get(streamId) ?? new Map<string, EventEnvelope>();
					if (!keys.has(k)) keys.set(k, envelope);
					byKey.set(streamId, keys);
				}
				appended.push(envelope);
				first ??= at;
				last = at;
			}
			heads.set(streamId, { revision: seq, ownerEpoch: nextEpoch });
			for (const entry of handlers)
				for (const event of appended)
					if (matches(entry.filter, event)) void entry.handler(event);
			const result: AppendResult = { streamId, appended, deduped };
			if (first !== undefined) result.firstPosition = first;
			if (last !== undefined) result.lastPosition = last;
			return result;
		},
		async *read(streamId: string, fromSeq = 1): AsyncIterable<EventEnvelope> {
			for (const entry of (byStream.get(streamId) ?? []).slice())
				if (entry.event.seq >= fromSeq) yield entry.event;
		},
		subscribe(filter, handler) {
			const entry = { filter, handler };
			handlers.add(entry);
			return { unsubscribe: () => handlers.delete(entry) };
		},
		async snapshot(streamId, state, seq): Promise<SnapshotRecord> {
			return { streamId, state, seq, savedAt: iso(clock.now()) };
		},
		async *readAll(
			options: ReadAllOptions = {},
		): AsyncIterable<PositionedEvent> {
			const source =
				options.filter?.streamId !== undefined
					? (byStream.get(options.filter.streamId) ?? [])
					: log;
			let count = 0;
			for (const entry of source.slice()) {
				if (options.after !== undefined && entry.position <= options.after)
					continue;
				if (options.filter && !matches(options.filter, entry.event)) continue;
				if (options.limit !== undefined && count >= options.limit) return;
				count += 1;
				yield entry;
			}
		},
		async commit(request: DurableCommitRequest): Promise<DurableCommitResult> {
			const result = await store.append(
				request.streamId,
				[...request.events],
				request.append,
			);
			return { ...result, effects: [] };
		},
		getStreamHead(streamId: string) {
			const head = heads.get(streamId) ?? { revision: 0, ownerEpoch: 0n };
			return { streamId, revision: head.revision, ownerEpoch: head.ownerEpoch };
		},
		async claimSubscription(options): Promise<SubscriptionLease> {
			const k = key(options.subscriptionId, options.partitionId);
			const existing = leases.get(k);
			const now = clock.now();
			if (
				existing &&
				existing.expiresAtMs > now &&
				existing.holderId !== options.holderId
			)
				throw new StaleFenceError(k, 0n, existing.fence);
			const fence = (existing?.fence ?? 0n) + 1n;
			const lease = {
				holderId: options.holderId,
				fence,
				expiresAtMs: now + (options.leaseTtlMs ?? 30_000),
			};
			leases.set(k, lease);
			return leaseOf(options.subscriptionId, options.partitionId, lease);
		},
		async renewSubscription(options): Promise<SubscriptionLease> {
			const k = key(options.subscriptionId, options.partitionId);
			const existing = leases.get(k);
			if (
				!existing ||
				existing.holderId !== options.holderId ||
				existing.fence !== options.fenceToken ||
				(consumer === "feed" && existing.expiresAtMs <= clock.now())
			)
				throw new StaleFenceError(k, options.fenceToken, existing?.fence ?? 0n);
			existing.expiresAtMs = clock.now() + (options.leaseTtlMs ?? 30_000);
			return leaseOf(options.subscriptionId, options.partitionId, existing);
		},
		async releaseSubscription(options) {
			const existing = leases.get(
				key(options.subscriptionId, options.partitionId),
			);
			if (
				existing &&
				existing.holderId === options.holderId &&
				existing.fence === options.fenceToken
			)
				existing.expiresAtMs = 0;
		},
		async loadCheckpoint(options) {
			return checkpoints.get(key(options.subscriptionId, options.partitionId));
		},
		async commitCheckpoint(options) {
			const k = key(options.subscriptionId, options.partitionId);
			const lease = leases.get(k);
			if (!lease || lease.fence !== options.fenceToken)
				throw new StaleFenceError(k, options.fenceToken, lease?.fence ?? 0n);
			const current = checkpoints.get(k);
			if (current && options.position < current.position)
				throw new CheckpointRegressionError(
					options.subscriptionId,
					options.partitionId,
					options.position,
					current.position,
				);
			const checkpoint: SubscriptionCheckpoint = {
				subscriptionId: options.subscriptionId as SubscriptionId,
				partitionId: options.partitionId as PartitionId,
				position: options.position as EventPosition,
				fenceToken: options.fenceToken as FenceToken,
				updatedAt: iso(clock.now()),
			};
			checkpoints.set(k, checkpoint);
			return checkpoint;
		},
	};
	function leaseOf(
		subscriptionId: string,
		partitionId: string,
		lease: Lease,
	): SubscriptionLease {
		return {
			subscriptionId: subscriptionId as SubscriptionId,
			partitionId: partitionId as PartitionId,
			holderId: lease.holderId,
			fenceToken: lease.fence as FenceToken,
			expiresAt: iso(lease.expiresAtMs),
		};
	}
	return store;
}

function idempotencyKeyOf(meta: JsonObject | undefined): string | undefined {
	const k = meta?.idempotencyKey;
	return typeof k === "string" && k !== "" ? k : undefined;
}

function matches(filter: StreamFilter, event: EventEnvelope): boolean {
	if (filter.streamId !== undefined && filter.streamId !== event.streamId)
		return false;
	if (filter.type !== undefined && filter.type !== event.type) return false;
	return true;
}
