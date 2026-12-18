import { DatabaseSync } from "node:sqlite";
import { create, fromJsonString } from "@bufbuild/protobuf";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { githubCiProviders as oracleProviders } from "../../../providers/ci/runner-catalog/src/provider-contracts.js";
import { ControlRecordSchema, JobSchema } from "../src/_generated/ci_pb.js";
import { LeaseStore } from "../src/store.js";

const at = "2026-11-02T12:00:00Z";
const owners = ["mine", "other", "mine", "mine", "other"];
const cursorLaw = "account subscriptions preserve event positions and payloads";
const cursors = [
	{ accountId: "mine", from: "latest", limit: 2 },
	{ accountId: "mine", from: 0, limit: 2 },
	{ accountId: "mine", from: 3, limit: 1 },
	{ accountId: "mine", from: "head", limit: 2 },
	{ accountId: "other", from: 5, limit: 2 },
	{ accountId: "absent", from: "latest", limit: 1 },
] as const;

oracleProperty({
	id: "ci-account-journal-subscription",
	owns: [
		"src/store.ts#LeaseStore.eventsSince",
		"src/store.ts#sequenced",
		"src/store.ts#LeaseStore.journalHead",
	],
	law: {
		statement:
			"A subscriber resumes after a global journal position and receives its own events in order with their original payloads. A newest-page request exposes whether older account events exist. A subscriber that catches up keeps its cursor.",
		authority:
			"packages/internal/ci/src/observer.ts (CiObserver) and packages/internal/ci/src/event-log.ts (EventCursor and accountEventPage)",
		limits:
			"Interleaved account control records in one SQLite partition, including subscribers starting at the current head.",
	},
	histories: cursors,
	model({ accountId, from, limit }) {
		const positions = owners.flatMap((owner, index) =>
			owner === accountId ? [index + 1] : [],
		);
		const after = from === "head" ? 2 : from;
		const eligible = positions.filter(
			(seq) => after === "latest" || seq > after,
		);
		const selected =
			after === "latest" ? eligible.slice(-limit) : eligible.slice(0, limit);
		return {
			heads: [0, 2, 5],
			events: selected.map((seq) => [
				seq,
				accountId,
				"ci.ControlRecordUpdated",
				at,
				`record-${seq}`,
				String(seq),
			]),
			cursor: selected.at(-1) ?? (after === "latest" ? 0 : after),
			more: after !== "latest" && eligible.length > limit,
			truncated: after === "latest" && eligible.length > limit,
		};
	},
	driver({ accountId, from, limit }, observe) {
		let store: LeaseStore | undefined;
		try {
			store = new LeaseStore(":memory:", undefined, {
				providers: oracleProviders,
			});
			const empty = store.journalHead();
			let head = empty;
			for (const [index, owner] of owners.entries()) {
				const seq = index + 1;
				store.putControlRecord(
					`record-${seq}`,
					owner,
					JSON.stringify({ value: String(seq) }),
					at,
				);
				if (seq === 2) head = store.journalHead();
			}
			const page = store.eventsSince({
				accountId,
				limit,
				...(from === "latest"
					? undefined
					: { after: from === "head" ? head : from }),
			});
			observe("page", {
				heads: [empty, head, store.journalHead()],
				events: page.events.map(({ seq, event }) => {
					if (!event) throw new Error("page has no event");
					const record = fromJsonString(ControlRecordSchema, event.detail);
					return [
						seq,
						event.accountId,
						event.type,
						event.at,
						record.key,
						JSON.parse(record.bodyJson).value,
					];
				}),
				cursor: page.cursor,
				more: page.more,
				truncated: page.truncated,
			});
		} catch (error) {
			observe("page", String(error));
		} finally {
			store?.close();
		}
	},
	check(_history, trace, expected) {
		return differs("page", cursorLaw, trace[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "a subscription advances beyond an unread account event",
			law: cursorLaw,
			history: { enumerated: 1 },
			corrupt: (trace) =>
				trace.map((entry) => ({
					...entry,
					value: { ...Object(entry.value), cursor: 5 },
				})),
		},
	],
});

const queueLaw = "pending attempts and their journal entries commit together";
const attempts = [
	{ id: 41, runAttempt: 2, labels: ["routed"] },
	{ id: 41, runAttempt: 3, labels: ["retry"] },
];
oracleProperty({
	id: "ci-sqlite-queue-visibility",
	owns: [
		"src/store.ts#LeaseStore.constructor",
		"src/store.ts#LeaseStore.atomic",
		"src/store.ts#LeaseStore.queue",
		"src/store.ts#LeaseStore.pendingJobs",
		"src/store.ts#LeaseStore.close",
	],
	law: {
		statement:
			"A pending attempt becomes visible once even with redelivery. The write transaction returns its caller's result and commits the journal and queue together. Rolling it back restores both, and closing the store closes its SQLite connection.",
		authority:
			"packages/internal/ci/src/store.ts (LeaseStore.atomic, queue, pendingJobs and close), packages/internal/ci/src/observer.ts (last committed job state)",
		limits:
			"One SQLite partition using an injected connection with two distinct attempts of the same workflow job.",
	},
	histories: [{ ending: "commit" }, { ending: "rollback" }] as const,
	model({ ending }) {
		const committed = ending === "commit";
		const pending = committed ? [attempts[1]] : [attempts[0]];
		const journal = committed
			? ["ci.JobQueued", "ci.JobQueued", "ci.JobCompleted"]
			: ["ci.JobQueued"];
		return {
			outcome: committed ? "write receipt" : "aborted batch",
			pending,
			journal,
			open: false,
		};
	},
	driver({ ending }, observe) {
		const db = new DatabaseSync(":memory:");
		try {
			const store = new LeaseStore(":memory:", db, {
				providers: oracleProviders,
			});
			const jobs = attempts.map((attempt) =>
				create(JobSchema, {
					...attempt,
					runId: 12,
					repository: "org/project",
					repositoryId: 6,
					installationId: 8,
					action: "queued",
				}),
			);
			const [first, second] = jobs;
			if (!first || !second) throw new Error("need two attempts");
			store.queue(first, at);
			store.queue(first, at);
			const abort = new Error("aborted batch");
			let outcome: string;
			try {
				outcome = store.atomic(() => {
					store.queue(second, at);
					store.observe({ ...first, action: "completed" }, at);
					if (ending === "rollback") throw abort;
					return "write receipt";
				});
			} catch (error) {
				if (error !== abort) throw error;
				outcome = abort.message;
			}
			const pending = store
				.pendingJobs()
				.map(({ id, runAttempt, labels }) => ({ id, runAttempt, labels }));
			const journal = store.events().map(({ type }) => type);
			store.close();
			observe("queue", { outcome, pending, journal, open: db.isOpen });
		} catch (error) {
			observe("queue", String(error));
		} finally {
			if (db.isOpen) db.close();
		}
	},
	check(_history, trace, expected) {
		return differs("queue", queueLaw, trace[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "an aborted queue update remains visible",
			law: queueLaw,
			history: { enumerated: 1 },
			corrupt: (trace) =>
				trace.map((entry) => ({
					...entry,
					value: { ...Object(entry.value), pending: attempts },
				})),
		},
	],
});
