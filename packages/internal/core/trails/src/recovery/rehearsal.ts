import { rmSync } from "node:fs";
import { stableDigest } from "../upgrade-preflight.js";
import { fingerprint } from "./files.js";
import {
	encodeSnapshot,
	recoverFiles,
	type SnapshotAccess,
	type SnapshotObject,
} from "./snapshot.js";

export interface MoveResource {
	readonly id: string;
	readonly kind: "web" | "worker" | "database" | "files" | "external";
	readonly bytes: number | null;
	readonly supported: boolean;
}

export interface MoveRequest {
	readonly source: string;
	readonly target: string;
	readonly applicationDigest: string;
	readonly routeDigest: string;
	readonly snapshotDigest: string;
	readonly sourceSchema: string;
	readonly supportedSchemas: readonly string[];
	readonly resources: readonly MoveResource[];
	readonly capacityBytes: number;
	readonly availableSlots: number;
	readonly egressMicrosPerGB: number | null;
	readonly overlapMicrosPerHour: number | null;
	readonly overlapMs: number;
	readonly dnsTtlMs: number;
	readonly freezeLimitMs: number;
	readonly budgetMicros: number;
	readonly validatedBackup: boolean;
}

function natural(value: number) {
	if (!Number.isSafeInteger(value) || value < 0)
		throw new Error(
			"Use a nonnegative safe integer for migration measurements",
		);
	return value;
}

function charge(quantity: number | null, rate: number | null, divisor: bigint) {
	if (rate === null || quantity === null) return null;
	return natural(
		Number(
			(BigInt(natural(quantity)) * BigInt(natural(rate)) + divisor - 1n) /
				divisor,
		),
	);
}

export function transferCost(
	input: MoveRequest,
	bytes: number | null,
	elapsedMs: number,
) {
	const egress = charge(bytes, input.egressMicrosPerGB, 1000000000n);
	const overlap = charge(elapsedMs, input.overlapMicrosPerHour, 3600000n);
	const total =
		egress === null || overlap === null ? null : natural(egress + overlap);
	return { egress, overlap, total };
}

function actionFor(resource: MoveResource, schemaOk: boolean) {
	if (!resource.supported)
		return {
			action: "blocked",
			next: "Prove the target supports this resource.",
		};
	switch (resource.kind) {
		case "external":
			return {
				action: "reuse",
				next: "Confirm the external binding without replacing it.",
			};
		case "web":
		case "worker":
			return {
				action: "recreate",
				next: "Prepare the pinned application with ingress and schedules disabled.",
			};
		case "database":
			if (!schemaOk)
				return {
					action: "blocked",
					next: "Verify database compatibility first.",
				};
			break;
		case "files":
			break;
		default:
			throw new Error("Unsupported resource kind");
	}
	return resource.bytes === null
		? { action: "blocked", next: "Measure the transfer size." }
		: {
				action: "copy",
				next: "Verify an isolated copy against its source checksum.",
			};
}

export function assessMove(input: MoveRequest) {
	const {
		source,
		target,
		applicationDigest,
		routeDigest,
		snapshotDigest,
		sourceSchema,
		supportedSchemas,
		resources,
		capacityBytes,
		availableSlots,
		egressMicrosPerGB,
		overlapMicrosPerHour,
		overlapMs,
		dnsTtlMs,
		freezeLimitMs,
		budgetMicros,
		validatedBackup,
	} = input;
	if (
		!source ||
		!target ||
		source === target ||
		!sourceSchema ||
		![applicationDigest, routeDigest, snapshotDigest].every((d) =>
			/^[a-f0-9]{64}$/.test(d),
		)
	)
		throw new Error(
			"Provide distinct placement identities, a schema and pinned artifact, route and snapshot hashes",
		);
	for (const field of [
		capacityBytes,
		availableSlots,
		overlapMs,
		dnsTtlMs,
		freezeLimitMs,
		budgetMicros,
	])
		natural(field);
	const ids = new Set<string>();
	const actions = resources
		.map(({ id, kind, bytes, supported }) => {
			if (!id || ids.has(id))
				throw new Error("Each migration resource needs a unique identity");
			ids.add(id);
			if (bytes !== null) natural(bytes);
			return {
				id,
				kind,
				bytes,
				...actionFor(
					{ id, kind, bytes, supported: supported === true },
					supportedSchemas.includes(sourceSchema),
				),
			};
		})
		.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	const movable = actions.filter(
		(row) => row.kind === "files" || row.kind === "database",
	);
	const transferBytes = movable.some((row) => row.bytes === null)
		? null
		: movable.reduce((sum, row) => natural(sum + (row.bytes ?? 0)), 0);
	const cost = transferCost(input, transferBytes, overlapMs);
	const blockers: string[] = [];
	if (
		!["web", "worker", "database", "files"].every((kind) =>
			actions.some((row) => row.kind === kind),
		)
	)
		blockers.push("Inventory the web, worker, database and files.");
	if (
		availableSlots <
			actions.filter((row) => row.kind === "web" || row.kind === "worker")
				.length ||
		transferBytes === null ||
		capacityBytes < transferBytes
	)
		blockers.push("Confirm enough destination compute and storage.");
	if (validatedBackup !== true)
		blockers.push("Prove a backup restore before copying.");
	if (cost.total === null || cost.total > budgetMicros)
		blockers.push("Verify the rates and spending limit.");
	if (freezeLimitMs === 0 || overlapMs < freezeLimitMs)
		blockers.push("Reserve paid overlap for the full freeze.");
	for (const row of actions)
		if (row.action === "blocked") blockers.push(`${row.id}: ${row.next}`);
	const digest = stableDigest({
		source,
		target,
		applicationDigest,
		routeDigest,
		snapshotDigest,
		sourceSchema,
		supportedSchemas: [...supportedSchemas].sort(),
		actions,
		capacityBytes,
		availableSlots,
		egressMicrosPerGB,
		overlapMicrosPerHour,
		overlapMs,
		dnsTtlMs,
		freezeLimitMs,
		budgetMicros,
		validatedBackup,
	});
	return {
		actions,
		blockers,
		transferBytes,
		cost,
		digest,
		abortBefore: "first target write",
	};
}

export async function rehearseMove(
	input: MoveRequest,
	approval: string,
	open: () => Promise<readonly SnapshotObject[]>,
	targetRoot: string,
	access: Pick<SnapshotAccess, "verify" | "now">,
) {
	const request = structuredClone(input);
	const plan = assessMove(request);
	if (plan.blockers.length || approval !== plan.digest)
		throw new Error("Review blockers and approve this exact move");
	const started = natural(access.now());
	const objects = await open();
	const transferBytes = objects.reduce((sum, row) => sum + row.bytes.length, 0);
	if (
		transferBytes !== plan.transferBytes ||
		fingerprint(encodeSnapshot(objects)) !== request.snapshotDigest
	)
		throw new Error("Snapshot changed after approval");
	const target = await recoverFiles(targetRoot, objects, access.verify);
	try {
		const elapsedMs = natural(access.now() - started);
		const upperMs = natural(elapsedMs + request.dnsTtlMs);
		return {
			digest: plan.digest,
			transferBytes,
			elapsedMs,
			downtime: {
				lowerMs: elapsedMs,
				upperMs,
				assumes:
					"One full copy and read check at measured throughput, plus zero to one DNS TTL.",
			},
			withinFreeze: upperMs <= request.freezeLimitMs,
		};
	} finally {
		rmSync(target, { recursive: true, force: true });
	}
}
