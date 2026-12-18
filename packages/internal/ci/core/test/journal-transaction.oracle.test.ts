import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { create } from "@bufbuild/protobuf";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { githubCiProviders as oracleProviders } from "../../../providers/ci/runner-catalog/src/provider-contracts.js";
import fixture from "../data-models/fixtures/valid/configuration.json" with {
	type: "json",
};
import { ConfigurationSchema, JobSchema } from "../src/_generated/ci_pb.js";
import { LeaseStore } from "../src/store.js";

const law = "one writer for budget revision, control record and lease";
const time = "2026-10-27T12:00:00Z";
const histories = [{ ending: "commit" }, { ending: "rollback" }] as const;

class SavepointConnection extends DatabaseSync {
	private latestSavepoint: string | undefined;

	override exec(sql: string): void {
		super.exec(sql);
		const opened = /^SAVEPOINT\s+(.+)$/iu.exec(sql)?.[1];
		if (opened) this.latestSavepoint = opened;
	}

	canRollbackFailedScope(): boolean {
		if (!this.latestSavepoint) throw new Error("no nested scope observed");
		try {
			super.exec(`ROLLBACK TO SAVEPOINT ${this.latestSavepoint}`);
			return true;
		} catch (error) {
			if (
				error instanceof Error &&
				error.message.startsWith("no such savepoint:")
			)
				return false;
			throw error;
		}
	}
}

oracleProperty({
	id: "ci-budget-journal-transaction",
	owns: [
		"src/store.ts#LeaseStore.transaction",
		"src/store.ts#LeaseStore.jobOwner",
		"src/store.ts#LeaseStore.controlRecord",
		"src/store.ts#LeaseStore.append",
	],
	law: {
		statement:
			"A writer holds the partition before reading its budget. The revision, control record and funded lease commit or roll back together and replay to the same account. A competing writer can retry after the transaction ends.",
		authority:
			"packages/internal/ci/src/store.ts, single-writer partition and atomic write transaction; packages/internal/ci/test/configuration-store.test.ts, configuration revision and replay",
		limits:
			"Two connections to one real SQLite WAL partition. Cross-ledger transactions and external provider effects have separate laws.",
	},
	histories,
	model({ ending }) {
		const committed = ending === "commit";
		return {
			competitor: "busy",
			openAfterNestedFailure: [false, false, false],
			revision: committed ? 1 : 0,
			record: committed ? '{"phase":"funded"}' : null,
			holds: committed ? [12] : [],
			mine: committed ? ["ci.ControlRecordUpdated", "ci.LeaseReserved"] : [],
			other: ["ci.ControlRecordUpdated"],
			unowned: "",
		};
	},
	driver({ ending }, observe) {
		const directory = mkdtempSync(join(tmpdir(), "hobo-ci-journal-"));
		const path = join(directory, "partition.sqlite");
		const writerConnection = new SavepointConnection(path);
		const writer = new LeaseStore(path, writerConnection, {
			providers: oracleProviders,
		});
		const connection = new DatabaseSync(path);
		const second = new LeaseStore(path, connection, {
			providers: oracleProviders,
		});
		try {
			connection.exec("PRAGMA busy_timeout=0");
			const config = create(ConfigurationSchema, fixture);
			const account = config.accounts[0];
			const offer = account?.offers[0];
			if (!account || !offer) throw new Error("fixture has no CI offer");
			Object.assign(account, {
				budgetMicros: 100,
				maxRuntimeMinutes: 1,
				startupMinutes: 1,
			});
			Object.assign(offer, {
				budgetMicros: 100,
				enabled: true,
				bridgeAcknowledged: true,
				priceMicrosPerMinute: 6,
				observedAt: time,
				validUntil: "2026-10-28T12:00:00Z",
			});
			const job = create(JobSchema, {
				id: 7,
				runId: 17,
				runAttempt: 1,
				repositoryId: 1,
				installationId: 1,
				repository: "example/repository",
				action: "queued",
			});
			writer.observe({ ...job, id: 6, action: "completed" }, time);
			const abort = new Error("abort fixture batch");
			let competitor = "committed";
			const openAfterNestedFailure: boolean[] = [];
			try {
				writer.atomic(() => {
					const revision = writer.configuration()?.revision ?? 0;
					try {
						second.putControlRecord("competitor", "other", "{}", time);
					} catch (error) {
						if (
							!(error instanceof Error) ||
							!("errcode" in error) ||
							error.errcode !== 5
						)
							throw error;
						competitor = "busy";
					}

					if (competitor === "committed") return;
					for (let i = 0; i < 3; i++) {
						try {
							writer.atomic(() => {
								throw abort;
							});
						} catch (error) {
							if (error !== abort) throw error;
						}

						openAfterNestedFailure.push(
							writerConnection.canRollbackFailedScope(),
						);
					}
					writer.configureWithRecord(
						config,
						revision,
						time,
						"release",
						account.id,
						'{"phase":"funded"}',
					);
					writer.reserve(account, job, time);
					if (ending === "rollback") throw abort;
				});
			} catch (error) {
				if (error !== abort) throw error;
			}
			second.putControlRecord("competitor", "other", "{}", time);
			const types = (accountId: string) =>
				second
					.eventsSince({ accountId, after: 0, limit: 10 })
					.events.map(({ event }) => event?.type);
			for (const stage of ["committed partition", "replayed partition"]) {
				if (stage === "replayed partition") second.rebuild();
				observe(stage, {
					competitor,
					openAfterNestedFailure,
					revision: second.configuration()?.revision ?? 0,
					record: second.controlRecord("release")?.bodyJson ?? null,
					holds: second.all().map((lease) => lease.reservedPaidMicros),
					mine: types(account.id),
					other: types("other"),
					unowned: second
						.events()
						.find((event) => event.type === "ci.JobCompleted")?.accountId,
				});
			}
		} finally {
			second.close();
			writer.close();
			rmSync(directory, { recursive: true, force: true });
		}
	},
	check(_history, trace, expected) {
		return (
			differs(
				"partition",
				law,
				trace.map((entry) => entry.value),
				[expected, expected],
			) ?? pass
		);
	},
	calibrations: [
		{
			name: "a competing writer acquired the partition during budget evaluation",
			law,
			history: { enumerated: 0 },
			corrupt: (trace) =>
				trace.map((entry) => ({
					...entry,
					value: { ...Object(entry.value), competitor: "committed" },
				})),
		},
	],
});
