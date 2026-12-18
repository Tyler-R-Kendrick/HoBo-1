import { createHash } from "node:crypto";
import { accessSync, constants, statfsSync } from "node:fs";
import { availableParallelism, freemem } from "node:os";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import type { SqliteConnection } from "@hobo/core/sqlite";
import {
	type ParsedHostLease,
	parseHostLease,
	parseHostSample,
	parseOperationName,
} from "../_generated/cue/management/parse.js";
import type { HostSample } from "../_generated/cue/management/types.js";
import {
	HostLeaseSchema,
	HostSampleSchema,
} from "../_generated/operations_pb.js";
import {
	HostRefusal,
	heartbeatEndpoint,
	lifetime,
	maintainHeartbeat,
	sendHeartbeat,
} from "./host-channel.js";

export function inspectLocalHost(directory: string, privateIngress: boolean) {
	const disk = statfsSync(directory, { bigint: true });
	let writable = false;
	try {
		accessSync(directory, constants.W_OK);
		writable = true;
	} catch {
		writable = false;
	}
	return parseHostSample({
		architecture: process.arch,
		runtime: `node:${process.versions.node}`,
		privateIngress,
		writable,
		cpuSlots: availableParallelism(),
		memoryMiB: Math.floor(freemem() / 1048576),
		diskMiB: Number((disk.bavail * disk.bsize) / 1048576n),
	});
}

export function assessHost(
	sample: HostSample | undefined,
	request: HostSample,
) {
	const need = parseHostSample(request);
	if (!sample)
		return {
			status: "unreachable",
			actions: [
				"Reconnect the outbound host process and repeat the read-only check.",
			],
		} as const;
	const state = parseHostSample(sample);
	const actions: string[] = [];
	if (state.architecture !== need.architecture)
		actions.push("Select an image for the observed architecture.");
	if (state.runtime !== need.runtime)
		actions.push("Use a compatible runtime on the host.");
	if (!state.privateIngress && need.privateIngress)
		actions.push(
			"Verify a private connection before adding internal services.",
		);
	if (!state.writable && need.writable)
		actions.push("Grant access to the managed data directory.");
	if (state.cpuSlots < need.cpuSlots)
		actions.push("Reserve more CPU capacity.");
	if (state.memoryMiB < need.memoryMiB) actions.push("Free working memory.");
	if (state.diskMiB < need.diskMiB)
		actions.push("Free space on the data volume.");
	return {
		status: actions.length ? "blocked" : "ready",
		actions,
		sample: state,
	} as const;
}

type Scope = Readonly<{ tenant: string; host: string; principal: string }>;
const expired = -2;
const awaitingContact = -1;
type Decision = Readonly<{
	action: "enroll" | "reconnect" | "revoke";
	revision: number;
	digest: string;
}>;
type Approval = (scope: Scope, decision: Decision) => boolean;

function fingerprint(
	scope: Scope,
	action: Decision["action"],
	revision: number,
	request: HostSample,
	sample?: HostSample,
) {
	const digest = createHash("sha256").update(
		JSON.stringify([
			action,
			...key(scope),
			parseOperationName(scope.principal),
			revision,
		]),
	);
	for (const input of [request, sample]) {
		if (!input) continue;
		const bytes = toBinary(
			HostSampleSchema,
			create(HostSampleSchema, parseHostSample(input)),
		);
		digest.update(String(bytes.length)).update(":").update(bytes);
	}
	return digest.digest("hex");
}

function key(scope: Scope) {
	return [
		parseOperationName(scope.tenant),
		parseOperationName(scope.host),
	] as const;
}

function decodeHostLease(
	bytes: import("@hobo/core/sqlite").SqliteOutputValue | undefined,
) {
	if (!(bytes instanceof Uint8Array)) throw new Error("Missing host lease");
	const { tenant, host, principal, generation, expiresMs } = fromBinary(
		HostLeaseSchema,
		bytes,
	);
	return parseHostLease({ tenant, host, principal, generation, expiresMs });
}

export class HostController {
	static readonly sendHeartbeat = sendHeartbeat;
	static readonly maintainHeartbeat = maintainHeartbeat;
	endpoint(
		credentials: Parameters<typeof heartbeatEndpoint>[0],
		identify: Parameters<typeof heartbeatEndpoint>[1],
	) {
		return heartbeatEndpoint(
			credentials,
			identify,
			decodeHostLease,
			(actor, lease) => this.heartbeat(actor, lease),
		);
	}
	constructor(
		private readonly db: SqliteConnection,
		private readonly authorize: Approval,
		private readonly clock = Date.now,
	) {
		db.exec(`CREATE TABLE IF NOT EXISTS hobo_managed_hosts (
 tenant TEXT NOT NULL,host TEXT NOT NULL, lease BLOB NOT NULL, revoked INTEGER NOT NULL CHECK(revoked IN(0,1)),
 last_seen INTEGER NOT NULL,request TEXT NOT NULL, PRIMARY KEY (tenant,host))`);
	}
	private record(scope: Scope, now = this.clock()) {
		const row = this.db
			.prepare(
				"SELECT lease,revoked,last_seen,request FROM hobo_managed_hosts WHERE tenant=? AND host=?",
			)
			.get(...key(scope));
		if (!row) return;
		const lease = decodeHostLease(row.lease);
		if (
			lease.tenant !== scope.tenant ||
			lease.host !== scope.host ||
			lease.principal !== parseOperationName(scope.principal)
		)
			throw new Error("Host belongs to another identity");
		let seen = Number(row.last_seen);
		if (
			row.revoked === 0 &&
			seen !== expired &&
			Number.isSafeInteger(now) &&
			now >= lease.expiresMs
		) {
			this.db
				.prepare(
					"UPDATE hobo_managed_hosts SET last_seen=? WHERE tenant=? AND host=? AND lease=? AND revoked=0",
				)
				.run(
					expired,
					...key(scope),
					toBinary(HostLeaseSchema, create(HostLeaseSchema, lease)),
				);
			seen = expired;
		}
		return {
			lease,
			revoked: row.revoked !== 0,
			seen,
			request: row.request,
		};
	}
	review(
		scope: Scope,
		action: Decision["action"],
		request: HostSample,
		sample?: HostSample,
	) {
		const entry = this.record(scope);
		const revision = entry?.lease.generation ?? 0;
		const checked = assessHost(sample, request);
		const digest = fingerprint(scope, action, revision, request, sample);
		return {
			action,
			revision,
			digest,
			checked,
			transport: "outbound-only",
			controller: "HoBo host controller",
			scope: { ...scope },
			revoke:
				"Revoke this host lease to disconnect automation. Workloads and their data remain on the host.",
		} as const;
	}
	change(
		scope: Scope,
		approval: Decision,
		request: HostSample,
		sample?: HostSample,
	) {
		this.record(scope);
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const result = this.commitChange(scope, approval, request, sample);
			this.db.exec("COMMIT");
			return result;
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}
	private commitChange(
		scope: Scope,
		approval: Decision,
		request: HostSample,
		sample?: HostSample,
	) {
		const now = this.clock();
		const current = this.record(scope);
		if (!Number.isSafeInteger(now) || now < 0)
			throw new Error("Invalid host clock");
		if (!["enroll", "reconnect", "revoke"].includes(approval.action))
			throw new Error("Unknown host change");
		const review = this.review(scope, approval.action, request, sample);
		if (
			fingerprint(
				scope,
				approval.action,
				approval.revision,
				request,
				sample,
			) !== approval.digest
		)
			throw new Error("Host review changed");
		if (
			this.authorize(scope, {
				action: approval.action,
				revision: approval.revision,
				digest: approval.digest,
			}) !== true
		)
			throw new Error("Host change requires owner approval");
		if (current?.request === approval.digest) {
			if (current.revoked && approval.action === "revoke") return undefined;
			if (
				current.revoked ||
				current.seen === expired ||
				current.lease.expiresMs <= now
			)
				throw new Error("Expired or revoked host session");
			return current.lease;
		}
		if (
			approval.revision !== review.revision ||
			approval.digest !== review.digest
		)
			throw new Error("Host review changed");
		const revoke = approval.action === "revoke";
		if (!revoke && review.checked.status !== "ready")
			throw new Error("Host requirements unmet");
		if (
			approval.action === "enroll"
				? current !== undefined && !current.revoked
				: !current || current.revoked
		)
			throw new Error("Review the current host state");
		const lease = parseHostLease({
			tenant: scope.tenant,
			host: scope.host,
			principal: scope.principal,
			generation: review.revision + 1,
			expiresMs: now + lifetime,
		});
		this.db
			.prepare(`INSERT INTO hobo_managed_hosts VALUES(?,?,?,?,?,?)
 ON CONFLICT(tenant,host) DO UPDATE SET lease=excluded.lease,revoked=excluded.revoked,last_seen=excluded.last_seen,request=excluded.request`)
			.run(
				...key(scope),
				toBinary(HostLeaseSchema, create(HostLeaseSchema, lease)),
				Number(revoke),
				awaitingContact,
				approval.digest,
			);
		return revoke ? undefined : lease;
	}
	heartbeat(actor: Scope, session: ParsedHostLease) {
		const lease = parseHostLease(session);
		const now = this.clock();
		if (
			!Number.isSafeInteger(now) ||
			now < 0 ||
			now < lease.expiresMs - lifetime ||
			actor.host !== lease.host ||
			actor.tenant !== lease.tenant ||
			actor.principal !== lease.principal
		)
			throw new HostRefusal("Stale host session");
		if (now >= lease.expiresMs) {
			this.record(actor, now);
			throw new HostRefusal("Stale host session");
		}
		const result = this.db
			.prepare(
				"UPDATE hobo_managed_hosts SET last_seen=? WHERE tenant=? AND host=? AND lease=? AND revoked=0 AND last_seen<>? AND last_seen<=?",
			)
			.run(
				now,
				...key(lease),
				toBinary(HostLeaseSchema, create(HostLeaseSchema, lease)),
				expired,
				now,
			);
		if (Number(result.changes) !== 1)
			throw new HostRefusal("Stale host session");
	}
	status(scope: Scope) {
		const now = this.clock();
		const row = this.record(scope, now);
		const connected =
			!!row &&
			!row.revoked &&
			Number.isSafeInteger(now) &&
			Number.isSafeInteger(row.seen) &&
			row.seen >= 0 &&
			row.seen >= row.lease.expiresMs - lifetime &&
			now >= row.seen &&
			now - row.seen <= 30_000 &&
			now < row.lease.expiresMs;
		return {
			automation: connected ? "available" : "unavailable",
			workloads: "independent",
			state: row?.revoked
				? "revoked"
				: row?.seen === expired
					? "expired"
					: row
						? "enrolled"
						: "absent",
			lastSeen: row && row.seen >= 0 ? row.seen : undefined,
		} as const;
	}
}
