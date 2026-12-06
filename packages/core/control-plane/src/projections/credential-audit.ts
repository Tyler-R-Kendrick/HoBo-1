import type { EventEnvelope } from "@hobo/core";
import { defineProjection, type Projection } from "@hobo/data-cqrs";

export const CREDENTIAL_AUDIT_RETENTION = Object.freeze({
	class: "security-audit",
	neverCompact: true,
	streamPolicy: "retain-token-identity-session-audit",
});

export const CREDENTIAL_AUDIT_RETENTION_FLOOR_DAYS = 2555;
export const CREDENTIAL_AUDIT_RETENTION_FLOOR_MS =
	CREDENTIAL_AUDIT_RETENTION_FLOOR_DAYS * 24 * 60 * 60 * 1000;

export const CREDENTIAL_AUDIT_EVENTS = Object.freeze({
	IdentityIssued: "identity.Issued",
	IdentityRotated: "identity.Rotated",

	MigrationStarted: "identity.MigrationStarted",
	DualLinked: "identity.DualLinked",
	ShadowVerified: "identity.ShadowVerified",
	DualConsistencyChecked: "identity.DualConsistencyChecked",
	MigrationProgressed: "identity.MigrationProgressed",
	Migrated: "identity.Migrated",
	MigrationCutover: "identity.MigrationCutover",
	MigrationAborted: "identity.MigrationAborted",
	MigrationCompensated: "identity.MigrationCompensated",
	TokenGranted: "token.Granted",
	TokenUsed: "token.Used",
	TokenRevoked: "token.Revoked",
	SessionStarted: "session.Started",
	SessionRevoked: "session.Revoked",
	ConnectionCreated: "connection.Created",
	ConnectionAuthorized: "connection.Authorized",
	ConnectionTokenIssued: "connection.TokenIssued",
	ConnectionRevoked: "connection.Revoked",
	ConnectionNeedsReauth: "connection.NeedsReauth",

	ConfigResolved: "config.Resolved",

	SecretAccessed: "secret.Accessed",
} as const);

export const CREDENTIAL_AUDIT_EVENT_PREFIXES = Object.freeze([
	"identity.",
	"token.",
	"session.",
	"connection.",
	"config.",
	"secret.",
]);

export function isCredentialAuditEvent(event: EventEnvelope): boolean {
	return CREDENTIAL_AUDIT_EVENT_PREFIXES.some((prefix) =>
		event.type.startsWith(prefix),
	);
}

export type CredentialGrantStatus = "granted" | "used" | "revoked";

// domain-view: parse-don't-validate derived type of CredentialAuditScope.
export interface CredentialAuditScope {
	port: string;
	resource: string;
	action: string;
}

// domain-view: parse-don't-validate derived type of CredentialGrantAudit.
export interface CredentialGrantAudit {
	grantId: string;
	svidSubject?: string;
	scope?: CredentialAuditScope;
	tokenRef?: string;
	status: CredentialGrantStatus;
	grantedAt?: string;
	usedAt?: string;
	revokedAt?: string;
	revokedReason?: string;
	useCount: number;
}

// domain-view: parse-don't-validate derived type of CredentialAuditTimelineEntry.
export interface CredentialAuditTimelineEntry {
	seq: number;
	type: string;
	grantId?: string;
}

// domain-view: the CredentialAudit read-model row, one per correlationId. Its

export interface CredentialAuditRow {
	correlationId: string;
	grants: Record<string, CredentialGrantAudit>;
	identityIds: string[];
	sessionIds: string[];

	connectionIds: string[];

	configNames: string[];

	secretValueRefs: string[];

	migrationIds: string[];
	timeline: CredentialAuditTimelineEntry[];
	grantCount: number;
	useCount: number;
	revokeCount: number;

	configResolveCount: number;
	secretAccessCount: number;

	migrationEventCount: number;
}

function correlationKey(event: EventEnvelope): string {
	const data = event.data as
		| { correlationId?: string; grantId?: string }
		| undefined;
	return (
		event.correlationId ??
		data?.correlationId ??
		data?.grantId ??
		event.streamId
	);
}

function base(
	row: CredentialAuditRow | undefined,
	correlationId: string,
): CredentialAuditRow {
	return row
		? {
				...row,
				grants: { ...row.grants },
				identityIds: [...row.identityIds],
				sessionIds: [...row.sessionIds],
				connectionIds: [...(row.connectionIds ?? [])],
				configNames: [...(row.configNames ?? [])],
				secretValueRefs: [...(row.secretValueRefs ?? [])],
				migrationIds: [...(row.migrationIds ?? [])],
				timeline: [...row.timeline],
			}
		: {
				correlationId,
				grants: {},
				identityIds: [],
				sessionIds: [],
				connectionIds: [],
				configNames: [],
				secretValueRefs: [],
				migrationIds: [],
				timeline: [],
				grantCount: 0,
				useCount: 0,
				revokeCount: 0,
				configResolveCount: 0,
				secretAccessCount: 0,
				migrationEventCount: 0,
			};
}

function noteConnection(
	row: CredentialAuditRow,
	connectionId: string | undefined,
): void {
	if (!connectionId) return;
	if (!row.connectionIds.includes(connectionId)) {
		row.connectionIds = [...row.connectionIds, connectionId];
	}
}

function noteMigration(
	row: CredentialAuditRow,
	migrationId: string | undefined,
): void {
	if (!migrationId) return;
	if (!row.migrationIds.includes(migrationId)) {
		row.migrationIds = [...row.migrationIds, migrationId];
	}
	row.migrationEventCount = (row.migrationEventCount ?? 0) + 1;
}

function foldMigrationEvent(
	row: CredentialAuditRow | undefined,
	event: EventEnvelope,
): CredentialAuditRow {
	const data = event.data as { migrationId?: string };
	const next = base(row, correlationKey(event));
	noteMigration(next, data.migrationId);
	next.timeline = [...next.timeline, { seq: event.seq, type: event.type }];
	return next;
}

function grant(row: CredentialAuditRow, grantId: string): CredentialGrantAudit {
	const existing = row.grants[grantId];
	return existing
		? { ...existing }
		: { grantId, status: "granted", useCount: 0 };
}

export const credentialAuditProjection: Projection<CredentialAuditRow> =
	defineProjection<CredentialAuditRow>({
		name: "credential-audit",
		key: correlationKey,
		on: {
			[CREDENTIAL_AUDIT_EVENTS.IdentityIssued]: (row, event) => {
				const data = event.data as { identityId: string };
				const next = base(row, correlationKey(event));
				if (!next.identityIds.includes(data.identityId)) {
					next.identityIds = [...next.identityIds, data.identityId];
				}
				next.timeline = [
					...next.timeline,
					{ seq: event.seq, type: event.type },
				];
				return next;
			},
			[CREDENTIAL_AUDIT_EVENTS.IdentityRotated]: (row, event) => {
				const data = event.data as { identityId: string };
				const next = base(row, correlationKey(event));
				if (!next.identityIds.includes(data.identityId)) {
					next.identityIds = [...next.identityIds, data.identityId];
				}
				next.timeline = [
					...next.timeline,
					{ seq: event.seq, type: event.type },
				];
				return next;
			},
			[CREDENTIAL_AUDIT_EVENTS.MigrationStarted]: (row, event) =>
				foldMigrationEvent(row, event),
			[CREDENTIAL_AUDIT_EVENTS.DualLinked]: (row, event) =>
				foldMigrationEvent(row, event),
			[CREDENTIAL_AUDIT_EVENTS.ShadowVerified]: (row, event) =>
				foldMigrationEvent(row, event),
			[CREDENTIAL_AUDIT_EVENTS.DualConsistencyChecked]: (row, event) =>
				foldMigrationEvent(row, event),
			[CREDENTIAL_AUDIT_EVENTS.MigrationProgressed]: (row, event) =>
				foldMigrationEvent(row, event),
			[CREDENTIAL_AUDIT_EVENTS.Migrated]: (row, event) =>
				foldMigrationEvent(row, event),
			[CREDENTIAL_AUDIT_EVENTS.MigrationCutover]: (row, event) =>
				foldMigrationEvent(row, event),
			[CREDENTIAL_AUDIT_EVENTS.MigrationAborted]: (row, event) =>
				foldMigrationEvent(row, event),
			[CREDENTIAL_AUDIT_EVENTS.MigrationCompensated]: (row, event) =>
				foldMigrationEvent(row, event),
			[CREDENTIAL_AUDIT_EVENTS.TokenGranted]: (row, event) => {
				const data = event.data as {
					grantId: string;
					svidSubject?: string;
					tokenRef?: string;
					scope?: CredentialAuditScope;
					connectionId?: string;
				};
				const next = base(row, correlationKey(event));
				const g = grant(next, data.grantId);
				g.status = "granted";
				g.grantedAt = event.ts;
				if (data.svidSubject !== undefined) g.svidSubject = data.svidSubject;
				if (data.tokenRef !== undefined) g.tokenRef = data.tokenRef;
				if (data.scope !== undefined) g.scope = data.scope;
				next.grants[data.grantId] = g;
				next.grantCount += 1;
				noteConnection(next, data.connectionId);
				next.timeline = [
					...next.timeline,
					{ seq: event.seq, type: event.type, grantId: data.grantId },
				];
				return next;
			},
			[CREDENTIAL_AUDIT_EVENTS.ConnectionCreated]: (row, event) => {
				const data = event.data as { connectionId: string };
				const next = base(row, correlationKey(event));
				noteConnection(next, data.connectionId);
				next.timeline = [
					...next.timeline,
					{ seq: event.seq, type: event.type },
				];
				return next;
			},
			[CREDENTIAL_AUDIT_EVENTS.ConnectionAuthorized]: (row, event) => {
				const data = event.data as { connectionId: string };
				const next = base(row, correlationKey(event));
				noteConnection(next, data.connectionId);
				next.timeline = [
					...next.timeline,
					{ seq: event.seq, type: event.type },
				];
				return next;
			},
			[CREDENTIAL_AUDIT_EVENTS.ConnectionTokenIssued]: (row, event) => {
				const data = event.data as {
					connectionId: string;
					grantId?: string;
				};
				const next = base(row, correlationKey(event));
				noteConnection(next, data.connectionId);
				next.timeline = [
					...next.timeline,
					{
						seq: event.seq,
						type: event.type,
						...(data.grantId !== undefined
							? { grantId: data.grantId }
							: undefined),
					},
				];
				return next;
			},
			[CREDENTIAL_AUDIT_EVENTS.ConnectionRevoked]: (row, event) => {
				const data = event.data as { connectionId: string };
				const next = base(row, correlationKey(event));
				noteConnection(next, data.connectionId);
				next.timeline = [
					...next.timeline,
					{ seq: event.seq, type: event.type },
				];
				return next;
			},
			[CREDENTIAL_AUDIT_EVENTS.ConnectionNeedsReauth]: (row, event) => {
				const data = event.data as { connectionId: string };
				const next = base(row, correlationKey(event));
				noteConnection(next, data.connectionId);
				next.timeline = [
					...next.timeline,
					{ seq: event.seq, type: event.type },
				];
				return next;
			},
			[CREDENTIAL_AUDIT_EVENTS.TokenUsed]: (row, event) => {
				const data = event.data as { grantId: string };
				const next = base(row, correlationKey(event));
				const g = grant(next, data.grantId);

				if (g.status !== "revoked") g.status = "used";
				g.usedAt = event.ts;
				g.useCount += 1;
				next.grants[data.grantId] = g;
				next.useCount += 1;
				next.timeline = [
					...next.timeline,
					{ seq: event.seq, type: event.type, grantId: data.grantId },
				];
				return next;
			},
			[CREDENTIAL_AUDIT_EVENTS.TokenRevoked]: (row, event) => {
				const data = event.data as { grantId: string; reason?: string };
				const next = base(row, correlationKey(event));
				const g = grant(next, data.grantId);
				g.status = "revoked";
				g.revokedAt = event.ts;
				if (data.reason !== undefined) g.revokedReason = data.reason;
				next.grants[data.grantId] = g;
				next.revokeCount += 1;
				next.timeline = [
					...next.timeline,
					{ seq: event.seq, type: event.type, grantId: data.grantId },
				];
				return next;
			},
			[CREDENTIAL_AUDIT_EVENTS.SessionStarted]: (row, event) => {
				const data = event.data as { sessionId: string };
				const next = base(row, correlationKey(event));
				if (!next.sessionIds.includes(data.sessionId)) {
					next.sessionIds = [...next.sessionIds, data.sessionId];
				}
				next.timeline = [
					...next.timeline,
					{ seq: event.seq, type: event.type },
				];
				return next;
			},
			[CREDENTIAL_AUDIT_EVENTS.SessionRevoked]: (row, event) => {
				const data = event.data as { sessionId: string };
				const next = base(row, correlationKey(event));
				if (!next.sessionIds.includes(data.sessionId)) {
					next.sessionIds = [...next.sessionIds, data.sessionId];
				}
				next.timeline = [
					...next.timeline,
					{ seq: event.seq, type: event.type },
				];
				return next;
			},
			[CREDENTIAL_AUDIT_EVENTS.ConfigResolved]: (row, event) => {
				const data = event.data as {
					name?: string;
					valueRef?: string;
					source?: string;
					redacted?: boolean;
				};
				const next = base(row, correlationKey(event));
				if (data.name && !next.configNames.includes(data.name)) {
					next.configNames = [...next.configNames, data.name];
				}
				next.configResolveCount += 1;
				next.timeline = [
					...next.timeline,
					{ seq: event.seq, type: event.type },
				];
				return next;
			},
			[CREDENTIAL_AUDIT_EVENTS.SecretAccessed]: (row, event) => {
				const data = event.data as {
					name?: string;
					valueRef?: string;
					versionId?: string;
					grantId?: string;
					plaintextPresent?: boolean;
				};

				if (data.plaintextPresent === true) {
					throw new Error(
						"CredentialAudit: secret.Accessed claimed plaintextPresent",
					);
				}
				const next = base(row, correlationKey(event));
				if (data.valueRef && !next.secretValueRefs.includes(data.valueRef)) {
					next.secretValueRefs = [...next.secretValueRefs, data.valueRef];
				}
				next.secretAccessCount += 1;
				next.timeline = [
					...next.timeline,
					{
						seq: event.seq,
						type: event.type,
						...(data.grantId !== undefined
							? { grantId: data.grantId }
							: undefined),
					},
				];
				return next;
			},
		},
	});

export interface CompactionResult {
	retained: EventEnvelope[];
	droppedCount: number;

	auditPreserved: boolean;
}

export function compactCredentialAuditStream(
	events: readonly EventEnvelope[],
	options: { now?: number; retentionFloorMs?: number } = {},
): CompactionResult {
	const now = options.now ?? Date.now();
	const floorMs =
		options.retentionFloorMs ?? CREDENTIAL_AUDIT_RETENTION_FLOOR_MS;
	const auditTotal = events.filter(isCredentialAuditEvent).length;

	const retained = events.filter((event) => {
		if (isCredentialAuditEvent(event)) return true;
		return now - Date.parse(event.ts) <= floorMs;
	});

	const auditRetained = retained.filter(isCredentialAuditEvent).length;
	return {
		retained,
		droppedCount: events.length - retained.length,
		auditPreserved: auditRetained === auditTotal,
	};
}
