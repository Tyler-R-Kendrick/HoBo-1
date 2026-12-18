import type {
	AppendOptions,
	AppendResult,
	DurableCommitRequest,
	DurableCommitResult,
	DurableEventStore,
	EventEnvelope,
	EventInput,
	PositionedEvent,
	ReadAllOptions,
	SnapshotRecord,
	StreamFilter,
	Subscription,
} from "@hobo/core";
import { PersistenceUnavailableError } from "@hobo/core/eventstore";
import type { JsonValue } from "@hobo/core/json";
import { installedSqliteProvider } from "@hobo/core/sqlite";
import {
	createMemoryNodeSqliteDriver,
	createSqliteConnectionDriver,
	SqliteJournal,
} from "@hobo/data-eventstore-sqlite/connection";
import { detectBrowserPersistence, hasOpfs } from "./detect.js";
import type {
	BrowserPersistenceMode,
	BrowserStorageOpenOptions,
} from "./types.js";

export interface BrowserEventStore extends DurableEventStore {
	readonly persistenceMode: BrowserPersistenceMode;
	close(): void;
	/** @internal */
	journal(): SqliteJournal;
}

export async function createBrowserEventStore(
	options: BrowserStorageOpenOptions,
): Promise<BrowserEventStore> {
	const detection = detectBrowserPersistence({
		...(options.allowTransient !== undefined
			? { allowTransient: options.allowTransient }
			: undefined),
		...(options.multiTab !== undefined
			? { multiTab: options.multiTab }
			: undefined),
	});

	if (detection.mode === "unavailable") {
		throw new PersistenceUnavailableError(
			detection.reason ?? "browser persistence unavailable",
		);
	}

	const opfsJournal = openOpfsJournal(options.partitionId);
	if (opfsJournal) {
		return wrapJournal(opfsJournal, "opfs-sahpool");
	}

	if (
		options.allowTransient === true ||
		detection.mode === "transient-memory"
	) {
		const journal = new SqliteJournal(createMemoryNodeSqliteDriver(), {
			nativePragmas: false,
			partitionId: options.partitionId,
		});
		return wrapJournal(journal, "transient-memory");
	}

	throw new PersistenceUnavailableError(
		"SQLite durable open unavailable: no installed SQLite provider stores databases in OPFS (install @hobo/data-wasm-sqlite in a dedicated worker); pass allowTransient:true for explicit non-durable mode",
	);
}

function wrapJournal(
	journal: SqliteJournal,
	mode: BrowserPersistenceMode,
): BrowserEventStore {
	return Object.freeze({
		persistenceMode: mode,
		append(
			streamId: string,
			events: EventInput[],
			opts: AppendOptions,
		): Promise<AppendResult> {
			return journal.append(streamId, events, opts);
		},
		commit(request: DurableCommitRequest): Promise<DurableCommitResult> {
			return journal.commit(request);
		},
		read(streamId: string, fromSeq?: number): AsyncIterable<EventEnvelope> {
			return journal.read(streamId, fromSeq);
		},
		readAll(options?: ReadAllOptions): AsyncIterable<PositionedEvent> {
			return journal.readAll(options);
		},
		subscribe(
			filter: StreamFilter,
			handler: (event: EventEnvelope) => void | Promise<void>,
		): Subscription {
			return journal.subscribe(filter, handler);
		},
		snapshot(
			streamId: string,
			state: JsonValue,
			seq: number,
		): Promise<SnapshotRecord> {
			return journal.snapshot(streamId, state, seq);
		},
		loadSnapshot<S>(streamId: string) {
			return journal.loadSnapshot<S>(streamId);
		},
		claimSubscription: journal.claimSubscription.bind(journal),
		renewSubscription: journal.renewSubscription.bind(journal),
		releaseSubscription: journal.releaseSubscription.bind(journal),
		loadCheckpoint: journal.loadCheckpoint.bind(journal),
		commitCheckpoint: journal.commitCheckpoint.bind(journal),
		resetCheckpoint: journal.resetCheckpoint.bind(journal),
		journal: () => journal,
		close() {
			journal.close();
		},
	});
}

function opfsJournalLocation(partitionId: string): string {
	return `/hobo/${encodeURIComponent(partitionId)}.sqlite`;
}

function openOpfsJournal(partitionId: string): SqliteJournal | null {
	const provider = installedSqliteProvider();
	if (provider?.storage !== "opfs" || !hasOpfs()) return null;
	const connection = provider.open(opfsJournalLocation(partitionId), {
		readBigInts: true,
	});
	try {
		return new SqliteJournal(
			createSqliteConnectionDriver(connection, "browser"),
			{ partitionId },
		);
	} catch (error) {
		connection.close();
		throw error;
	}
}
