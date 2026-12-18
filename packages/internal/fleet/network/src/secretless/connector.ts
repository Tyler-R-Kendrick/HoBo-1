/**
 * Secretless connector (CyberArk-style mediation) for residual classical credentials.
 * Workload connects only to a local named endpoint; mediator holds short-lived material.
 * ADR-0027 + ADR-0130 named endpoints. Isolation tiers: shared | per-tenant | per-workload.
 */
import { randomUUID } from "node:crypto";

import {
	createPluginRegistry,
	type ProtocolPlugin,
	type SecretlessProtocolId,
} from "./plugins.js";

export type SecretlessProtocol = SecretlessProtocolId;

export type IsolationTier = "shared" | "per-tenant" | "per-workload";

export type SecretlessLease = Readonly<{
	leaseId: string;
	protocol: SecretlessProtocol;
	/** Local named endpoint the workload may dial (never the real credential). */
	localEndpoint: string;
	/** Opaque target descriptor (host:port or connection ref). */
	targetRef: string;
	expiresAt: string;
	/** Credential material is closed over — never enumerable. */
	hasCredential: true;
	isolation: IsolationTier;
	tenantId?: string;
	workloadId?: string;
}>;

export type LeaseHolder = Readonly<{
	tenantId?: string;
	workloadId?: string;
}>;

export type SecretlessMediation = {
	ok: boolean;
	protocol: SecretlessProtocol;
	bytesProxied: number;
	credentialExposedToWorkload: false;
};

export type SecretlessConnectorOptions = Readonly<{
	/** Base host for local named endpoints (default 127.0.0.1). */
	localHost?: string;
	/** Starting local port for leases. */
	basePort?: number;
	/** Default lease TTL seconds (≤ 15m for short-lived). */
	leaseTtlSeconds?: number;
	maxLeaseLifetimeSeconds?: number;
	/** Isolation tier (default per-tenant when tenantId provided, else shared). */
	isolation?: IsolationTier;
	/** Extra protocol plugins. */
	plugins?: readonly ProtocolPlugin[];
	now?: () => string;
}>;

type InternalLease = {
	lease: SecretlessLease;
	/** Closed over — never exposed via public APIs. */
	credentialMaterial: string;
	renewals: number;
	lifetimeEndsAt: number;
};

export type SecretlessConnector = {
	readonly openLease: (input: {
		protocol: SecretlessProtocol;
		targetRef: string;
		/** Short-lived material from resolution ladder — stays in mediator. */
		credentialMaterial: string;
		/** Optional named endpoint hostname (ADR-0130). */
		namedHost?: string;
		tenantId?: string;
		workloadId?: string;
		isolation?: IsolationTier;
	}) => SecretlessLease;
	readonly renewLease: (
		leaseId: string,
		holder?: LeaseHolder,
	) => SecretlessLease | null;
	readonly closeLease: (leaseId: string, holder?: LeaseHolder) => boolean;
	readonly getLease: (leaseId: string) => SecretlessLease | undefined;
	readonly mediate: (
		leaseId: string,
		holder?: LeaseHolder,
	) => SecretlessMediation;
	readonly listLeases: (filter?: {
		tenantId?: string;
		workloadId?: string;
	}) => readonly SecretlessLease[];
	readonly registerPlugin: (plugin: ProtocolPlugin) => void;
	readonly listPlugins: () => readonly ProtocolPlugin[];
};

/**
 * Mediator: workload never receives credentialMaterial.
 */
export function createSecretlessConnector(
	options: SecretlessConnectorOptions = {},
): SecretlessConnector {
	const localHost = options.localHost ?? "127.0.0.1";
	const ttl = options.leaseTtlSeconds ?? 900;
	const maxLifetime = options.maxLeaseLifetimeSeconds ?? ttl * 4;
	const defaultIsolation = options.isolation ?? "shared";
	const now = options.now ?? (() => new Date().toISOString());
	const leases = new Map<string, InternalLease>();
	const registry = createPluginRegistry(options.plugins ?? []);
	let portSeq = 0;

	function expireAt(from: string, lifetimeEndsAt: number): string {
		return new Date(
			Math.min(Date.parse(from) + ttl * 1000, lifetimeEndsAt),
		).toISOString();
	}

	function heldBy(
		leaseId: string,
		holder: LeaseHolder | undefined,
	): InternalLease | undefined {
		const internal = leases.get(leaseId);
		if (
			!internal ||
			(holder !== undefined &&
				(internal.lease.tenantId !== holder.tenantId ||
					internal.lease.workloadId !== holder.workloadId))
		)
			return undefined;
		if (Date.parse(now()) >= Date.parse(internal.lease.expiresAt)) {
			leases.delete(leaseId);
			return undefined;
		}
		return internal;
	}

	function refused(protocol: SecretlessProtocol): SecretlessMediation {
		return {
			ok: false,
			protocol,
			bytesProxied: 0,
			credentialExposedToWorkload: false,
		};
	}

	function resolveIsolation(input: {
		tenantId?: string;
		workloadId?: string;
		isolation?: IsolationTier;
	}): IsolationTier {
		if (input.isolation) return input.isolation;
		if (defaultIsolation !== "shared") return defaultIsolation;
		if (input.workloadId) return "per-workload";
		if (input.tenantId) return "per-tenant";
		return "shared";
	}

	return {
		openLease(input) {
			if (!input.credentialMaterial) {
				throw new Error("secretless lease requires credential material");
			}
			const plugin = registry.get(input.protocol);
			if (!plugin) {
				throw new Error(`no secretless plugin for protocol ${input.protocol}`);
			}
			portSeq += 1;
			const leaseId = `lease_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
			const port = (options.basePort ?? plugin.defaultBasePort) + portSeq;
			const host = input.namedHost ?? localHost;
			const localEndpoint = `${host}:${port}`;
			const isolation = resolveIsolation(input);
			const t = now();
			const lifetimeEndsAt = Date.parse(t) + maxLifetime * 1000;
			const lease: SecretlessLease = Object.freeze({
				leaseId,
				protocol: input.protocol,
				localEndpoint,
				targetRef: input.targetRef,
				expiresAt: expireAt(t, lifetimeEndsAt),
				hasCredential: true as const,
				isolation,
				...(input.tenantId !== undefined
					? { tenantId: input.tenantId }
					: undefined),
				...(input.workloadId !== undefined
					? { workloadId: input.workloadId }
					: undefined),
			});
			leases.set(leaseId, {
				lease,
				credentialMaterial: input.credentialMaterial,
				renewals: 0,
				lifetimeEndsAt,
			});
			return lease;
		},
		renewLease(leaseId, holder) {
			const internal = heldBy(leaseId, holder);
			if (!internal) return null;
			const t = now();
			if (Date.parse(t) >= internal.lifetimeEndsAt) return null;
			const renewed: SecretlessLease = Object.freeze({
				...internal.lease,
				expiresAt: expireAt(t, internal.lifetimeEndsAt),
			});
			leases.set(leaseId, {
				...internal,
				lease: renewed,
				renewals: internal.renewals + 1,
			});
			return renewed;
		},
		closeLease(leaseId, holder) {
			return heldBy(leaseId, holder) !== undefined && leases.delete(leaseId);
		},
		getLease(leaseId) {
			return leases.get(leaseId)?.lease;
		},
		mediate(leaseId, holder) {
			const internal = heldBy(leaseId, holder);
			if (!internal)
				return refused(leases.get(leaseId)?.lease.protocol ?? "tcp");
			const plugin = registry.get(internal.lease.protocol);
			if (!plugin) return refused(internal.lease.protocol);
			return plugin.handshake({
				targetRef: internal.lease.targetRef,
				credentialMaterial: internal.credentialMaterial,
				localEndpoint: internal.lease.localEndpoint,
			});
		},
		listLeases(filter) {
			let items = [...leases.values()].map((i) => i.lease);
			if (filter?.tenantId) {
				items = items.filter((l) => l.tenantId === filter.tenantId);
			}
			if (filter?.workloadId) {
				items = items.filter((l) => l.workloadId === filter.workloadId);
			}
			return Object.freeze(
				items.sort((a, b) => a.leaseId.localeCompare(b.leaseId)),
			);
		},
		registerPlugin(plugin) {
			registry.register(plugin);
		},
		listPlugins() {
			return registry.list();
		},
	};
}

/** Postgres-oriented helper: open lease to named endpoint for app DB. */
export function openPostgresSecretlessLease(
	connector: SecretlessConnector,
	input: {
		targetRef: string;
		credentialMaterial: string;
		namedHost?: string;
		tenantId?: string;
		workloadId?: string;
	},
): SecretlessLease {
	return connector.openLease({
		protocol: "postgres",
		targetRef: input.targetRef,
		credentialMaterial: input.credentialMaterial,
		...(input.namedHost !== undefined
			? { namedHost: input.namedHost }
			: undefined),
		...(input.tenantId !== undefined
			? { tenantId: input.tenantId }
			: undefined),
		...(input.workloadId !== undefined
			? { workloadId: input.workloadId }
			: undefined),
	});
}

export function openMysqlSecretlessLease(
	connector: SecretlessConnector,
	input: {
		targetRef: string;
		credentialMaterial: string;
		namedHost?: string;
		tenantId?: string;
	},
): SecretlessLease {
	return connector.openLease({
		protocol: "mysql",
		targetRef: input.targetRef,
		credentialMaterial: input.credentialMaterial,
		...(input.namedHost !== undefined
			? { namedHost: input.namedHost }
			: undefined),
		...(input.tenantId !== undefined
			? { tenantId: input.tenantId }
			: undefined),
	});
}

export function openRedisSecretlessLease(
	connector: SecretlessConnector,
	input: {
		targetRef: string;
		credentialMaterial: string;
		namedHost?: string;
		tenantId?: string;
	},
): SecretlessLease {
	return connector.openLease({
		protocol: "redis",
		targetRef: input.targetRef,
		credentialMaterial: input.credentialMaterial,
		...(input.namedHost !== undefined
			? { namedHost: input.namedHost }
			: undefined),
		...(input.tenantId !== undefined
			? { tenantId: input.tenantId }
			: undefined),
	});
}
