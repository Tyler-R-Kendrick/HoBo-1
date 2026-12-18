import { createHash } from "node:crypto";
import { z } from "zod";
import {
	collectPullEvidence,
	type EvidenceRead,
	type PullEvidence,
	repositoryPath,
} from "./evidence.js";
import {
	createEvidenceJournal,
	type ReviewCheckpoint,
} from "./evidence-journal.js";
import type { RelayConnection } from "./relay.js";

const roles = ["review", "stewardship", "analytics", "issues"] as const;
type Role = (typeof roles)[number];
interface Schedule {
	intervalMs: number;
	enabled: (connection: RelayConnection) => boolean;
	reconcile?: boolean;
	run: (
		evidence: PullEvidence,
		signal: AbortSignal,
		checkpoint?: ReviewCheckpoint,
	) => Promise<void>;
}

const related = z.object({
	pull_requests: z
		.array(z.object({ number: z.int().positive() }))
		.max(100)
		.optional(),
});
const notice = z.object({
	installation: z.object({ id: z.int().positive() }),
	repository: z.object({ full_name: z.string() }),
	check_run: related.optional(),
	check_suite: related.optional(),
	workflow_run: related.optional(),
	workflow_job: related.optional(),
	sender: z.object({ id: z.int().positive() }),
	pull_request: z.object({ number: z.int().positive() }).optional(),
});

const keyFor = (target: RelayConnection) =>
	`${target.installationId}:${repositoryPath(target)}`;
export type EvidenceScheduler = ReturnType<typeof createEvidenceScheduler>;

export function createEvidenceScheduler(options: {
	read: EvidenceRead;
	journalPath?: string;
	schedules: Partial<Record<Role, Schedule>>;
	queueEnabled?: (connection: RelayConnection) => boolean;
	events?: {
		ownActorId: number;
		verify: (body: Uint8Array, signature: string) => boolean;
	};
	onFailure?: (role: Role | "capture", connection: RelayConnection) => void;
	now?: () => number;
}) {
	const now = options.now ?? Date.now;
	const lifetime = new AbortController();
	const failures = new Map<string, number>();

	const active = new Set<string>();
	for (const schedule of Object.values(options.schedules)) {
		if (
			!Number.isSafeInteger(schedule.intervalMs) ||
			schedule.intervalMs < 10000 ||
			schedule.intervalMs > 86400000
		)
			throw new Error("Invalid evidence interval");
	}

	const journal = createEvidenceJournal(options.journalPath ?? ":memory:");
	function receive(event: string, body: Uint8Array, signature: string) {
		try {
			if (
				!options.events ||
				lifetime.signal.aborted ||
				body.length > 262144 ||
				![
					"pull_request",
					"pull_request_review",
					"pull_request_review_comment",
					"check_run",
					"check_suite",
					"workflow_job",
					"workflow_run",
					"merge_group",
				].includes(event) ||
				options.events.verify(body, signature) !== true
			)
				return false;
			const payload = notice.parse(JSON.parse(new TextDecoder().decode(body)));
			if (payload.sender.id === options.events.ownActorId) return false;
			const key = keyFor({
				installationId: payload.installation.id,
				repository: payload.repository.full_name,
			});
			const digest = createHash("sha256").update(body).digest("hex");
			const associated = (
				payload.check_run ??
				payload.check_suite ??
				payload.workflow_run ??
				payload.workflow_job
			)?.pull_requests;
			return journal.offer(
				key,
				payload.pull_request?.number ??
					(associated?.length === 1 ? associated[0]?.number : undefined) ??
					0,
				digest,
				now(),
			);
		} catch {
			return false;
		}
	}

	function permitted(role: Role, connection: RelayConnection) {
		try {
			return options.schedules[role]?.enabled(connection) === true;
		} catch {
			return false;
		}
	}
	function failed(role: Role | "capture", connection: RelayConnection) {
		try {
			options.onFailure?.(role, connection);
		} catch {
			return;
		}
	}
	async function pass(connection: RelayConnection) {
		const key = keyFor(connection);
		if (lifetime.signal.aborted || active.has(key)) return;
		const hints = journal.pending(key);
		const selected = roles.filter(
			(role) =>
				permitted(role, connection) &&
				(journal.cursor(`${key}:${role}`).due <= now() || hints.length > 0),
		);
		if (!selected.length) return;
		active.add(key);
		const signal = AbortSignal.any([
			lifetime.signal,
			AbortSignal.timeout(30000),
		]);
		const interrupted = new Promise<void>((resolve) => {
			signal.addEventListener("abort", () => resolve(), { once: true });
		});
		async function capture() {
			const retry = new Set<number>();
			const requested = new Map(
				selected.map((role) => [role, journal.cursor(`${key}:${role}`).page]),
			);
			const pages = new Set(requested.values());
			for (const page of pages) {
				signal.throwIfAborted();
				const scheduled = selected.filter(
					(role) => requested.get(role) === page,
				);
				const numbers = new Set<number>();
				for (const hint of hints) if (hint.number) numbers.add(hint.number);
				const pulls = z
					.array(z.object({ number: z.int().positive() }))
					.max(5)
					.parse(
						await options.read(
							connection,
							`${repositoryPath(connection)}/pulls?state=open&sort=created&direction=asc&per_page=5&page=${page}`,
							signal,
						),
					);
				for (const pull of pulls) numbers.add(pull.number);
				if (scheduled.includes("stewardship"))
					for (const number of journal.revisit(key)) numbers.add(number);
				for (const number of numbers) {
					const evidence = await collectPullEvidence(
						options.read,
						connection,
						number,
						signal,
					);
					if (!evidence) {
						retry.add(number);
						continue;
					}
					for (const role of scheduled) {
						const schedule = options.schedules[role];
						const id = `${key}:${role}`;
						const revision = `${id}:${number}`;
						if (
							!schedule ||
							!permitted(role, connection) ||
							(failures.get(id) ?? 0) > now() ||
							signal.aborted
						)
							continue;
						if (role !== "stewardship" && !evidence.review.complete) continue;
						const digest = createHash("sha256")
							.update(JSON.stringify(evidence.review))
							.digest("hex");
						if (role === "review" && journal.reviewed(revision, digest, now()))
							continue;
						try {
							const checkpoint =
								role === "review" && schedule.reconcile
									? journal.checkpoint(
											revision,
											evidence.review.repository,
											number,
											now(),
										)
									: undefined;
							const input = structuredClone(evidence);
							if (checkpoint) await schedule.run(input, signal, checkpoint);
							else await schedule.run(input, signal);
							signal.throwIfAborted();

							if (role === "review")
								journal.remember(revision, digest, now(), checkpoint?.next);
							if (role === "stewardship")
								journal.tracked(
									key,
									number,
									evidence.state === "merged" || evidence.state === "closed",
									now(),
								);
							failures.delete(id);
						} catch {
							failures.set(id, now() + schedule.intervalMs);
							failed(role, connection);
						}
					}
				}
				signal.throwIfAborted();
				for (const role of scheduled)
					journal.advance(
						`${key}:${role}`,
						pulls.length === 5 ? page + 1 : 1,
						now() + (options.schedules[role]?.intervalMs ?? 60000),
					);
			}
			if (
				!selected.some((role) => (failures.get(`${key}:${role}`) ?? 0) > now())
			)
				for (const hint of hints)
					if (!retry.has(hint.number)) journal.acknowledge(hint.digest);
		}
		try {
			await Promise.race([capture(), interrupted]);
			signal.throwIfAborted();
		} catch {
			failed("capture", connection);
		} finally {
			active.delete(key);
		}
	}
	return {
		pass,
		receive,
		queueEnabled: (connection: RelayConnection) =>
			!options.queueEnabled || options.queueEnabled(connection) === true,
		close: () => {
			if (!lifetime.signal.aborted) {
				lifetime.abort();
				journal.close();
			}
		},
	};
}
