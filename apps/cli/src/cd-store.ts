import type { CdStoreSelection } from "@hobo/cd-core/compose";
import {
	createMemoryNodeSqliteDriver,
	createNodeSqliteDriver,
	SqliteJournal,
} from "@hobo/data-eventstore-sqlite";
import type { DurableEventStore } from "@hobo-labs/core";

export type CdFleetStatus = Readonly<{
	writer: string | undefined;
	shortfalls: readonly string[];
}>;

export type OpenedCdStore = Readonly<{
	store: DurableEventStore;
	backend: CdStoreSelection["backend"];
	fleet?: () => CdFleetStatus;
	maintain?: () => Promise<void>;
	close(): Promise<void>;
}>;

export type CdSecretReader = (entry: string) => Promise<string | undefined>;

export type CdStoreOpener = (
	selection: CdStoreSelection,
	clock: Readonly<{ now: () => number }>,
	readSecret?: CdSecretReader,
) => Promise<OpenedCdStore>;

function sqlite(
	driver: ReturnType<typeof createNodeSqliteDriver>,
	clock: Readonly<{ now: () => number }>,
): DurableEventStore {
	const journal = new SqliteJournal(driver, {
		clock: { now: () => new Date(clock.now()).toISOString() },
	});
	// oxlint-disable-next-line anti-slop/no-chained-type-assertions -- SAFETY: SqliteJournal implements the DurableEventStore surface (storage-sqlite journal.ts) without declaring it.
	return journal as unknown as DurableEventStore;
}

function warn(
	event: string,
	detail: Readonly<Record<string, string | readonly string[]>>,
): void {
	process.stderr.write(
		`${JSON.stringify({ level: "warn", event, ...detail })}\n`,
	);
}

async function openFleet(
	selection: Extract<CdStoreSelection, { backend: "postgres-fleet" }>,
	clock: Readonly<{ now: () => number }>,
	readSecret: CdSecretReader | undefined,
): Promise<OpenedCdStore> {
	if (readSecret === undefined)
		throw new Error(
			"the CD journal's fleet keeps its connection strings in the secret store; open it with access to the store (hobo cd up signs in)",
		);
	const connect = async (
		member: Readonly<{ id: string; urlEntry: string }>,
	) => {
		const url = await readSecret(member.urlEntry);
		if (url === undefined || !/^postgres(ql)?:\/\//u.test(url))
			throw new Error(
				`the secret store has no PostgreSQL connection string at ${member.urlEntry} for fleet member ${member.id}`,
			);
		return { id: member.id, connectionString: url };
	};
	const members = await Promise.all(selection.members.map(connect));
	const witnesses = await Promise.all(selection.witnesses.map(connect));
	const [
		{ createPostgresFleetEventStore },
		{ continuityFleetPlan, continuityShortfalls },
		{ cdJournalContinuity, journalMemberModels },
	] = await Promise.all([
		import("@hobo/data-eventstore-postgres"),
		import("@hobo-labs/engine/matching/routing"),
		import("@hobo/cd"),
	]);
	const plan = continuityFleetPlan(cdJournalContinuity());
	const store = createPostgresFleetEventStore({
		members,
		witnesses,
		plan,
		models: journalMemberModels(selection.members),
		poolSize: selection.poolSize,
		statementTimeoutMs: selection.statementTimeoutMs,
		minServerMajorVersion: selection.minMajorVersion,
		applicationName: "hobo-cd",
		decidedBy: `hobo-cd:${process.pid}`,
		now: clock.now,
	});
	const shortfalls = continuityShortfalls(plan, {
		standbys: Math.max(0, selection.members.length - 1),
		tickEveryMs: plan.copyEveryMs,
		witnesses: selection.witnesses.length,
		backupsPlaced: store.backupsPlaced(),
	}).map((shortfall) => shortfall.message);
	if (shortfalls.length > 0)
		warn("hobo_cd_journal_continuity_short", { tier: plan.tier, shortfalls });
	await store.tick();
	let running: Promise<void> | undefined;
	const maintain = (): Promise<void> => {
		if (running !== undefined) return running;
		const tick = store
			.tick()
			.then(() => undefined)
			.finally(() => {
				if (running === tick) running = undefined;
			});
		running = tick;
		return tick;
	};
	const timer = setInterval(() => {
		maintain().catch((error: Error) =>
			warn("hobo_cd_journal_fleet_tick_failed", { message: error.message }),
		);
	}, plan.copyEveryMs);
	timer.unref();
	return {
		store,
		backend: "postgres-fleet",
		fleet: () => ({ writer: store.writer(), shortfalls }),
		maintain,
		close: async () => {
			clearInterval(timer);
			await store.end();
		},
	};
}

export const openCdStore: CdStoreOpener = async (
	selection,
	clock,
	readSecret,
) => {
	switch (selection.backend) {
		case "sqlite": {
			const driver = createNodeSqliteDriver({ path: selection.path });
			const store = sqlite(driver, clock);
			return {
				store,
				backend: "sqlite",
				close: async () => driver.close(),
			};
		}
		case "memory": {
			const driver = createMemoryNodeSqliteDriver();
			return {
				store: sqlite(driver, clock),
				backend: "memory",
				close: async () => driver.close(),
			};
		}
		case "postgres-fleet":
			return openFleet(selection, clock, readSecret);
		case "postgres": {
			const { createPostgresEventStore } = await import(
				"@hobo/data-eventstore-postgres"
			);
			const store = createPostgresEventStore({
				config: {
					connectionString: selection.url,
					poolSize: selection.poolSize,
					statementTimeoutMs: selection.statementTimeoutMs,
					minServerMajorVersion: selection.minMajorVersion,
					applicationName: "hobo-cd",
				},
				clock: { now: () => new Date(clock.now()).toISOString() },
			});
			await store.ready();
			return {
				store,
				backend: "postgres",
				close: async () => {
					await store.end();
				},
			};
		}
	}
};
