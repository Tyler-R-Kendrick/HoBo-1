export {
	DEFAULT_METADATA_CODEC,
	DEFAULT_PAYLOAD_CODEC,
	DEFAULT_STATE_CODEC,
	decodeJson,
	decodeMetadata,
	decodePayload,
	encodeJson,
	encodeMetadata,
	encodePayload,
	type PayloadCodec,
	parseCodec,
	UnsupportedCodecError,
} from "./codec.js";
export {
	createMemoryNodeSqliteDriver,
	createSqliteConnectionDriver,
} from "./connection-driver.js";
export {
	asBigInt,
	asBytes,
	asNumber,
	asText,
	type SqliteDriver,
	type SqliteRunResult,
	type SqliteStatement,
	type SqliteValue,
} from "./driver.js";
export { createDeterministicId, createUlidGenerator } from "./ids.js";
export { assertIntegrity } from "./integrity.js";
export {
	type JournalOpenOptions,
	type ParsedEventInput,
	SqliteJournal,
	type SqliteSnapshotStore,
	type StreamHead,
} from "./journal.js";
export {
	createNodeSqliteDriver,
	type NodeSqliteDriverOptions,
} from "./node-driver.js";
export { JournalFormatError } from "./open.js";
export {
	assertQuorumEventStore,
	assertQuorumEventStoreJournal,
	createQuorumEventStore,
	type QuorumActorClaim,
	type QuorumClaimCheckpoint,
	type QuorumEventStore,
	type QuorumEventStoreIdentity,
	type QuorumEventStoreOptions,
	type QuorumNonExpiringClaims,
	type QuorumSubscriptionClaim,
	quorumEventStoreIdentity,
} from "./quorum-eventstore.js";
export {
	JOURNAL_SCHEMA_SQL,
	NATIVE_PRAGMAS,
	SCHEMA_VERSION,
} from "./schema.js";

export const HOBO_STORAGE_SQLITE_PACKAGE = "@hobo/data-eventstore-sqlite";
