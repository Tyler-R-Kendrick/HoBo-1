import { createHash } from "node:crypto";
import { type JobSubmitOutcome, parseJobSubmitRequest } from "@hobo/core/job";
import { type ActorSchedule, actor, type ScheduledFireInfo } from "rivetkit";
import { db, type RawAccess } from "rivetkit/db";
import { synchronousResult } from "./synchronous-result.js";

export interface RivetJobContext {
	readonly name: string;
	readonly key: readonly string[];
	readonly db: RawAccess;
	readonly schedule: Pick<ActorSchedule, "after">;
}
export interface RivetJobOptions {
	readonly actorName: string;
	readonly semanticDigest: string;
	readonly maxAttempts: number;
	readonly maxInFlight: number;
	readonly authorize: (
		claim: Readonly<{
			actorName: string;
			actorKey: readonly string[];
			attemptId: string;
			phase: "dispatch" | "disclose";
		}>,
	) => boolean;
	readonly verifyRun: (
		context: RivetJobContext,
		attemptId: string,
		fire: ScheduledFireInfo,
	) => boolean;
	readonly run: (
		context: RivetJobContext,
		input: Readonly<{ attemptId: string; payload: Uint8Array }>,
		fire: ScheduledFireInfo,
	) => void | Promise<void>;
}
const bindings = new WeakMap<object, object>();
export type RivetJobBinding = ReturnType<typeof createRivetJobActor>;
export function isRivetJobBinding(value: RivetJobBinding): boolean {
	try {
		return bindings.get(value) === value.actor;
	} catch {
		return false;
	}
}
export function createRivetJobActor(options: RivetJobOptions) {
	const {
		actorName,
		semanticDigest: sourceDigest,
		maxAttempts,
		maxInFlight,
		authorize,
		verifyRun,
		run,
	} = options;
	if (
		!/^[A-Za-z0-9._:-]{1,128}$/u.test(actorName) ||
		!/^sha256:[0-9a-f]{64}$/u.test(sourceDigest) ||
		!Number.isSafeInteger(maxAttempts) ||
		maxAttempts < 1 ||
		maxAttempts > 10_000 ||
		!Number.isSafeInteger(maxInFlight) ||
		maxInFlight < 1 ||
		maxInFlight > 128
	)
		throw new TypeError("rivet_job.invalid_options");
	const semanticDigest = `sha256:${createHash("sha256")
		.update(
			JSON.stringify([
				"hobo.rivet.job/v1",
				sourceDigest,
				actorName,
				maxAttempts,
				maxInFlight,
			]),
		)
		.digest("hex")}`;
	let active = 0;
	const allowed = (
		context: RivetJobContext,
		attemptId: string,
		phase: "dispatch" | "disclose",
	) => {
		try {
			return (
				context.name === actorName &&
				context.key.length > 0 &&
				context.key.length <= 16 &&
				synchronousResult(
					authorize({
						actorName,
						actorKey: [...context.key],
						attemptId,
						phase,
					}),
				) === true
			);
		} catch {
			return false;
		}
	};
	const unknown = (attemptId: string): JobSubmitOutcome => ({
		status: "unknown",
		attemptId,
	});
	const submit = async (
		context: RivetJobContext,
		value: { attemptId: string; payload: Uint8Array },
	): Promise<JobSubmitOutcome> => {
		let input: ReturnType<typeof parseJobSubmitRequest>;
		try {
			input = parseJobSubmitRequest(value);
		} catch {
			return { status: "rejected", code: "invalid-argument" };
		}
		if (!allowed(context, input.attemptId, "dispatch"))
			return { status: "rejected", code: "unauthorized" };
		if (active >= maxInFlight) return { status: "rejected", code: "capacity" };
		active++;
		const hash = createHash("sha256").update(input.payload).digest("hex");
		try {
			const decision = await context.db.transaction(async (tx) => {
				const rows = await tx.execute<{
					hash: string;
					digest: string;
					receipt: string | null;
				}>(
					"SELECT hash,digest,receipt FROM hobo_jobs WHERE id=?",
					input.attemptId,
				);
				if (rows.length > 1) throw new Error("invalid job record");
				if (rows.length === 1) {
					const row = rows[0];
					if (!row || row.digest !== semanticDigest)
						throw new Error("invalid job record");
					if (row.hash !== hash) return { status: "conflict" as const };
					if (row.receipt === null) return { status: "pending" as const };
					if (!/^[A-Za-z0-9-]{1,128}$/u.test(row.receipt))
						throw new Error("invalid receipt");
					return { status: "accepted" as const, receipt: row.receipt };
				}
				const count = await tx.execute<{ count: number }>(
					"SELECT count(*) AS count FROM hobo_jobs",
				);
				if (
					count.length !== 1 ||
					!Number.isSafeInteger(count[0]?.count) ||
					(count[0]?.count ?? -1) < 0
				)
					throw new Error("invalid count");
				if ((count[0]?.count ?? maxAttempts) >= maxAttempts)
					return { status: "capacity" as const };
				await tx.execute(
					"INSERT INTO hobo_jobs(id,hash,digest,receipt) VALUES(?,?,?,NULL)",
					input.attemptId,
					hash,
					semanticDigest,
				);
				return { status: "created" as const };
			});
			if (decision.status === "conflict")
				return { status: "rejected", code: "invalid-argument" };
			if (decision.status === "capacity")
				return { status: "rejected", code: "capacity" };
			if (decision.status === "pending") return unknown(input.attemptId);
			if (decision.status === "accepted")
				return allowed(context, input.attemptId, "disclose")
					? {
							status: "accepted",
							attemptId: input.attemptId,
							receipt: decision.receipt,
						}
					: unknown(input.attemptId);
			if (!allowed(context, input.attemptId, "dispatch"))
				return unknown(input.attemptId);
			const receipt = await context.schedule.after(
				0,
				"run",
				input.attemptId,
				input.payload,
				semanticDigest,
			);
			if (!/^[A-Za-z0-9-]{1,128}$/u.test(receipt))
				return unknown(input.attemptId);
			await context.db.transaction(async (tx) => {
				const rows = await tx.execute<{
					hash: string;
					digest: string;
					receipt: string | null;
				}>(
					"SELECT hash,digest,receipt FROM hobo_jobs WHERE id=?",
					input.attemptId,
				);
				if (
					rows.length !== 1 ||
					rows[0]?.hash !== hash ||
					rows[0]?.digest !== semanticDigest ||
					(rows[0]?.receipt !== null && rows[0]?.receipt !== receipt)
				)
					throw new Error("job record changed");
				await tx.execute(
					"UPDATE hobo_jobs SET receipt=? WHERE id=? AND receipt IS NULL",
					receipt,
					input.attemptId,
				);
			});
			return allowed(context, input.attemptId, "disclose")
				? { status: "accepted", attemptId: input.attemptId, receipt }
				: unknown(input.attemptId);
		} catch {
			return unknown(input.attemptId);
		} finally {
			active--;
		}
	};
	const definition = actor({
		db: db({
			onMigrate: async (database) => {
				await database.execute(
					"CREATE TABLE IF NOT EXISTS hobo_jobs(id TEXT PRIMARY KEY, hash TEXT NOT NULL, digest TEXT NOT NULL, receipt TEXT)",
				);
			},
		}),
		actions: {
			submit: (context, input: { attemptId: string; payload: Uint8Array }) =>
				submit(context, input),
			run: async (
				context,
				attemptId: string,
				payload: Uint8Array,
				digest: string,
				fire: ScheduledFireInfo,
			) => {
				const input = parseJobSubmitRequest({ attemptId, payload });
				if (
					digest !== semanticDigest ||
					!fire ||
					fire.kind !== "at" ||
					!/^[A-Za-z0-9-]{1,128}$/u.test(fire.id) ||
					synchronousResult(verifyRun(context, input.attemptId, fire)) !== true
				)
					throw new Error("rivet_job.run_unverified");
				const hash = createHash("sha256").update(input.payload).digest("hex");
				await context.db.transaction(async (tx) => {
					const rows = await tx.execute<{
						hash: string;
						digest: string;
						receipt: string | null;
					}>(
						"SELECT hash,digest,receipt FROM hobo_jobs WHERE id=?",
						input.attemptId,
					);
					if (
						rows.length !== 1 ||
						rows[0]?.hash !== hash ||
						rows[0]?.digest !== semanticDigest ||
						(rows[0]?.receipt !== null && rows[0]?.receipt !== fire.id)
					)
						throw new Error("rivet_job.record_mismatch");
					if (rows[0]?.receipt === null)
						await tx.execute(
							"UPDATE hobo_jobs SET receipt=? WHERE id=? AND receipt IS NULL",
							fire.id,
							input.attemptId,
						);
				});
				await run(context, input, fire);
			},
		},
	});
	const database: object = Object.getOwnPropertyDescriptor(
		definition.config,
		"db",
	)?.value;
	Object.freeze(database);
	Object.freeze(definition.config.actions);
	Object.freeze(definition.config.options);
	Object.freeze(definition.config);
	Object.freeze(definition);
	const binding = Object.freeze({
		actor: definition,
		actorName,
		semanticDigest,
		maxAttempts,
		maxInFlight,
	});
	bindings.set(binding, definition);
	return binding;
}
