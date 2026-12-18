import { createHash } from "node:crypto";
import { open, unlink } from "node:fs/promises";
import type { ArtifactStore, CdContext, Digest } from "@hobo/cd-core";
import { parseDigest, sha256Digest } from "@hobo/cd-core/artifacts";
import type {
	PostgresFleetEventStore,
	PostgresFleetMember,
} from "@hobo/data-eventstore-postgres";
import {
	canonicalJson,
	type DurableEventStore,
	type EventPosition,
} from "@hobo-labs/core";
import { openSqlite } from "@hobo-labs/core/sqlite";
import { z } from "zod";
import { type OpenedCdStore, openCdStore } from "./cd-store.js";
import { cloneAsJson } from "./json.js";

type JournalReader = Pick<DurableEventStore, "read" | "readAll">;
type Projection = Readonly<{
	digest: Digest;
	objects: readonly Digest[];
}>;
export type ReleaseSnapshot = Readonly<{
	tenant: string;
	generation: bigint;
	count: number;
	operations: number;
	acknowledged: number;
	recoverySequence: number;
	highWater: EventPosition;
	history: Digest;
	projection: Digest;
	objects: readonly Digest[];
}>;
export type RestoreDestination =
	| Readonly<{ backend: "sqlite"; backupPath: string; path: string }>
	| Readonly<{
			backend: "postgres";
			fleet: Pick<PostgresFleetEventStore, "restore" | "writer" | "backups">;
			backupName: string;
			member: PostgresFleetMember;
	  }>;
export type RecoveryLease = Readonly<{
	tenant: string;
	generation: bigint;
	expiresAtMs: number;
	activeWriters: number;
}>;
export interface RestoreBindings {
	readonly artifacts: Pick<ArtifactStore, "get">;
	project(store: JournalReader, ctx: CdContext): Promise<Projection>;
	authority(ctx: CdContext): Promise<RecoveryLease>;
	reconcile(
		store: JournalReader,
		ctx: CdContext,
	): Promise<Readonly<{ accepted: number; pending: number }>>;
}
export const RELEASE_RECOVERY_STREAM = "cd-release-recovery";
const operation = z.object({
	operationId: z.string(),
	requestDigest: z.string(),
	evidenceDigest: z.string().optional(),
});

export async function backupSqliteJournal(source: string, destination: string) {
	const handle = await open(destination, "wx", 0o600);
	await handle.close();
	try {
		const database = openSqlite(source, { readOnly: true });
		try {
			database.prepare("VACUUM INTO ?").run(destination);
		} finally {
			database.close();
		}
	} catch {
		await unlink(destination);
		throw new Error("SQLite journal backup incomplete");
	}
}

export async function captureReleaseSnapshot(
	store: JournalReader,
	generation: bigint,
	project: RestoreBindings["project"],
	ctx: CdContext,
): Promise<ReleaseSnapshot> {
	if (!ctx.tenant || generation <= 0n)
		throw new Error("invalid recovery scope");
	let cursor: EventPosition | undefined;
	let count = 0;
	const sequences = new Map<string, number>();
	const requests = new Map<Digest, Digest>();
	const accepted = new Set<Digest>();
	const checksum = createHash("sha256");
	for (;;) {
		let read = 0;
		const page =
			cursor === undefined ? { limit: 200 } : { after: cursor, limit: 200 };
		for await (const { position, event } of store.readAll(page)) {
			ctx.signal?.throwIfAborted();
			if (
				event.tenant !== ctx.tenant ||
				event.v !== 1 ||
				position !== (cursor ?? 0n) + 1n ||
				event.seq !== (sequences.get(event.streamId) ?? 0) + 1
			)
				throw new Error("incompatible journal or missing segment");
			sequences.set(event.streamId, event.seq);
			if (
				event.type === "release.OperationKeyBound" ||
				event.type === "release.OperationAccepted"
			) {
				const data = operation.parse(event.data);
				const id = parseDigest(data.operationId);
				const request = parseDigest(data.requestDigest);
				if (
					!id ||
					!request ||
					(requests.has(id) && requests.get(id) !== request)
				)
					throw new Error("invalid operation identity");
				if (event.type === "release.OperationKeyBound")
					requests.set(id, request);
				else {
					if (
						!requests.has(id) ||
						accepted.has(id) ||
						!parseDigest(data.evidenceDigest ?? "")
					)
						throw new Error("invalid operation receipt");
					accepted.add(id);
				}
			}
			checksum
				.update(canonicalJson([position.toString(), cloneAsJson(event)]))
				.update("\n");
			cursor = position;
			count++;
			read++;
		}
		if (read === 0) break;
	}
	if (!cursor) throw new Error("empty recovery source");
	const history = parseDigest(`sha256:${checksum.digest("hex")}`);
	const projection = await project(store, ctx);
	const objects = [...new Set(projection.objects)].sort();
	if (
		!history ||
		!parseDigest(projection.digest) ||
		!objects.length ||
		objects.some((key) => !parseDigest(key))
	)
		throw new Error("invalid recovery projection");
	return {
		tenant: ctx.tenant,
		generation,
		count,
		operations: requests.size,
		acknowledged: accepted.size,
		recoverySequence: sequences.get(RELEASE_RECOVERY_STREAM) ?? 0,
		highWater: cursor,
		history,
		projection: projection.digest,
		objects,
	};
}

async function restoreIntoEmpty(
	destination: RestoreDestination,
	ctx: CdContext,
): Promise<OpenedCdStore> {
	const clock = { now: ctx.now };
	if (destination.backend === "sqlite") {
		await backupSqliteJournal(destination.backupPath, destination.path);
		return openCdStore({ backend: "sqlite", path: destination.path }, clock);
	}
	const { fleet, backupName, member } = destination;
	const source = fleet.writer();
	const entry = (await fleet.backups()).find(
		(item) => item.name === backupName,
	);
	if (!source || source === member.id || entry?.source !== source)
		throw new Error("invalid PostgreSQL recovery member");
	const selection = {
		backend: "postgres",
		url: member.connectionString,
		poolSize: 2,
		statementTimeoutMs: 30000,
		minMajorVersion: 16,
	} as const;
	const standby = await openCdStore(selection, clock);
	try {
		for await (const row of standby.store.readAll({ limit: 1 })) {
			if (row.position > 0n)
				throw new Error("PostgreSQL recovery target is not empty");
		}
	} finally {
		await standby.close();
	}
	const restored = await fleet.restore({ into: member.id, name: backupName });
	if (restored.name !== backupName || restored.source !== source)
		throw new Error("PostgreSQL backup changed");
	return openCdStore(selection, clock);
}

function sameSnapshot(expected: ReleaseSnapshot, copy: ReleaseSnapshot) {
	return (
		expected.count === copy.count &&
		expected.operations === copy.operations &&
		expected.acknowledged === copy.acknowledged &&
		expected.recoverySequence === copy.recoverySequence &&
		expected.history === copy.history &&
		expected.highWater === copy.highWater &&
		expected.projection === copy.projection &&
		expected.objects.length === copy.objects.length &&
		expected.objects.every((key, index) => copy.objects[index] === key)
	);
}

export async function restoreReleaseJournal(
	backup: ReleaseSnapshot,
	destination: RestoreDestination,
	bindings: RestoreBindings,
	ctx: CdContext,
) {
	const expected = structuredClone(backup);
	const authority = async () => {
		ctx.signal?.throwIfAborted();
		const grant = await bindings.authority(ctx);
		if (
			!ctx.tenant ||
			grant.tenant !== ctx.tenant ||
			expected.tenant !== ctx.tenant ||
			grant.activeWriters !== 0 ||
			!Number.isSafeInteger(grant.expiresAtMs) ||
			grant.expiresAtMs <= ctx.now() ||
			grant.generation <= expected.generation
		)
			throw new Error("recovery authority unavailable");
		return grant.generation;
	};
	const generation = await authority();
	const reopened = await restoreIntoEmpty(destination, ctx);
	try {
		const snapshot = await captureReleaseSnapshot(
			reopened.store,
			expected.generation,
			bindings.project,
			ctx,
		);
		if (!sameSnapshot(expected, snapshot))
			throw new Error("stale or inconsistent restored journal");
		for (const digest of snapshot.objects) {
			ctx.signal?.throwIfAborted();
			const bytes = await bindings.artifacts.get(digest);
			if (!bytes || sha256Digest(bytes) !== digest)
				throw new Error("retained content unavailable");
		}
		const receipts = await bindings.reconcile(reopened.store, ctx);
		if (
			receipts.accepted < snapshot.acknowledged ||
			receipts.accepted + receipts.pending !== snapshot.operations ||
			![receipts.accepted, receipts.pending].every(
				(n) => Number.isSafeInteger(n) && n >= 0,
			)
		)
			throw new Error("invalid recovery receipts");
		const latest = await captureReleaseSnapshot(
			reopened.store,
			expected.generation,
			bindings.project,
			ctx,
		);
		if (!sameSnapshot(expected, latest) || (await authority()) !== generation)
			throw new Error("journal or authority changed during recovery");
		const result = await reopened.store.append(
			RELEASE_RECOVERY_STREAM,
			[
				{
					type: "release.RestoreActivated",
					data: {
						history: snapshot.history,
						position: snapshot.highWater.toString(),
						projection: snapshot.projection,
						generation: generation.toString(),
						...receipts,
					},
				},
			],
			{
				tenant: ctx.tenant,
				actor: ctx.principal,
				fenceToken: generation,
				expectedSeq: snapshot.recoverySequence,
			},
		);
		if (
			result.appended.length !== 1 ||
			result.lastPosition !== snapshot.highWater + 1n
		)
			throw new Error("recovery fence not established");
		return { snapshot, generation, receipts };
	} finally {
		await reopened.close();
	}
}
