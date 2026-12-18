import { randomUUID } from "node:crypto";
import {
	clone,
	create,
	equals,
	fromJsonString,
	toJson,
	toJsonString,
} from "@bufbuild/protobuf";
import type { BudgetPolicyEvaluationContext } from "@hobo/core";
import {
	openSqlite,
	type SqliteConnection,
	type SqliteOutputValue,
} from "@hobo/core/sqlite";
import {
	BudgetAdmissionDeniedError,
	type BudgetReservation,
	type BudgetSettlementEvidence,
	compareFinancialTime,
	validFinancialTime,
} from "@hobo/economics-broker";
import { stableHash } from "@hobo/economics-dispatcher";
import { allocationQuote } from "@hobo/economics-pricing/allocation";
import { z } from "zod";
import {
	accountEventPage,
	type EventCursor,
	eventCursorBounds,
	jobAccountId,
} from "./event-log.js";
import type { PipelineUsageObservation } from "./execution.js";
import {
	ACTIVE_STATES,
	type Account,
	type CiEventPage,
	CiEventSchema,
	type Configuration,
	ConfigurationSchema,
	type ConfigurationState,
	ConfigurationStateSchema,
	type ControlRecord,
	ControlRecordSchema,
	effectiveCiAccount,
	type Job,
	JobSchema,
	type Lease,
	LeaseSchema,
	type Pipeline,
	type PipelineResult,
	PipelineResultSchema,
	PipelineSchema,
	parseCiPolicy,
	parseConfiguration,
	route,
	SandboxAllowanceSchema,
	type SandboxPricing,
	SandboxPricingSchema,
	type SequencedCiEvent,
	SequencedCiEventSchema,
} from "./index.js";
import { validateIsolatedRetirementTransition } from "./isolated-retirement.js";
import {
	ciBudgetIdentity,
	ciBudgetPolicy,
	ciBudgetPolicyJson,
	ciQueueBudgetMs,
} from "./policy.js";
import { ciPayerId } from "./provider-account.js";
import type { CiProviderRegistry } from "./provider-contract.js";
import {
	type CiSharedBudgetHooks,
	ciExecutionDigest,
	ciFinancialPlanHash,
	ciRequestDigest,
	ciReservationId,
} from "./shared-budget.js";

import {
	ciUsageAtOrBefore,
	compareCiUsageInstants,
	shiftCiUsageInstant,
	validCiUsageWindow,
} from "./usage-time.js";

export { ciUsageAtOrBefore, compareCiUsageInstants, validCiUsageWindow };

/** A conservative bootstrap increase is operator policy, not a new usage observation. */
function preservesObservedSandboxPricing(
	previous: SandboxPricing | undefined,
	next: SandboxPricing | undefined,
): boolean {
	if (!previous || !next) return previous === next;
	return (
		next.bootstrapFixedMicros >= previous.bootstrapFixedMicros &&
		equals(
			SandboxPricingSchema,
			{ ...previous, bootstrapFixedMicros: next.bootstrapFixedMicros },
			next,
		)
	);
}

export function isUnassignedCiReservation(lease: Lease): boolean {
	return lease.state === "reserved" && lease.actualJobId === 0;
}

export function isOriginalCiWorkflowDemand(lease: Lease, job: Job): boolean {
	return (
		!lease.pipelineId &&
		lease.jobId === job.id &&
		lease.runAttempt === job.runAttempt &&
		lease.originalRunId === job.runId &&
		lease.repositoryId === job.repositoryId &&
		lease.installationId === job.installationId &&
		lease.repository.toLowerCase() === job.repository.toLowerCase()
	);
}

export function pipelineInputDigest(pipeline: Pipeline): string {
	return stableHash(toJson(PipelineSchema, pipeline));
}

function nativeCommandResult(
	lease: Lease,
	result: PipelineResult,
): PipelineResult {
	if (!lease.pipelineId || result.id !== lease.pipelineId)
		throw new Error("pipeline result does not match active durable execution");
	if (lease.result) {
		if (equals(PipelineResultSchema, lease.result, result)) return lease.result;
		if (lease.result.status !== "uncertain")
			throw new Error("native pipeline result is immutable");
	}
	return result;
}

type LeaseFinancialField =
	| "id"
	| "pipelineId"
	| "pipelineDigest"
	| "jobId"
	| "originalRunId"
	| "runAttempt"
	| "repositoryId"
	| "repository"
	| "installationId"
	| "runnerName"
	| "externalOperationId"
	| "budgetReleaseEvidenceRef"
	| "usageProvenance"
	| "usageEvidenceRef"
	| "paidMicros"
	| "billedMinutes"
	| "billedFreeMinutes"
	| "sandboxUsedAllowance"
	| "settledAt"
	| "accountId"
	| "offerId"
	| "provider"
	| "providerAccountId"
	| "runsOn"
	| "budgetTenantId"
	| "budgetId"
	| "budgetPeriodId"
	| "budgetPolicyRevision"
	| "budgetPolicyDigest"
	| "budgetAdmissionAttempt"
	| "reservedPaidMicros"
	| "reservedFreeMinutes"
	| "reservedMinutes"
	| "priceMicrosPerMinute"
	| "freeValidUntil"
	| "queueDeadlineAt"
	| "sandboxPricing"
	| "sandboxReservedAllowance";

export type LeaseProgress = Omit<Lease, LeaseFinancialField> & {
	readonly [K in keyof Pick<Lease, LeaseFinancialField>]: Readonly<Lease[K]>;
};

export function repinnedLease(
	lease: Lease | undefined,
	fromRunId: number,
	toRunId: number,
): Lease {
	if (!lease) throw new Error("run re-pin requires a stored lease");
	if (lease.pipelineId || lease.settledAt || !ACTIVE_STATES.has(lease.state))
		throw new Error("run re-pin requires an unsettled workflow lease");
	if (lease.budgetId)
		throw new Error("run re-pin cannot move a shared-budget hold");
	if (lease.originalRunId !== fromRunId)
		throw new Error("run re-pin does not match the lease's run");
	if (!Number.isSafeInteger(toRunId) || toRunId <= 0 || toRunId === fromRunId)
		throw new Error("run re-pin needs another positive run");
	const repinned = clone(LeaseSchema, lease);
	repinned.originalRunId = toRunId;
	return repinned;
}

export function leaseFinancialIdentity(lease: Lease): string {
	return JSON.stringify([
		lease.id,
		lease.pipelineId,
		lease.pipelineDigest,
		lease.jobId,
		lease.originalRunId,
		lease.runAttempt,
		lease.repositoryId,
		lease.repository,
		lease.installationId,
		lease.runnerName,
		lease.externalOperationId,
		lease.budgetReleaseEvidenceRef,
		lease.usageProvenance,
		lease.usageEvidenceRef,
		lease.paidMicros,
		lease.billedMinutes,
		lease.billedFreeMinutes,
		lease.sandboxUsedAllowance
			? toJsonString(SandboxAllowanceSchema, lease.sandboxUsedAllowance)
			: "",
		lease.settledAt,

		lease.settledAt && lease.usageCompletedAt,
		lease.settledAt && lease.state,
		lease.accountId,
		lease.offerId,
		lease.provider,
		lease.providerAccountId,
		lease.runsOn,
		lease.budgetTenantId,
		lease.budgetId,
		lease.budgetPeriodId,
		lease.budgetPolicyRevision,
		lease.budgetPolicyDigest,
		lease.budgetAdmissionAttempt,
		lease.reservedPaidMicros,
		lease.reservedFreeMinutes,
		lease.reservedMinutes,
		lease.priceMicrosPerMinute,
		lease.freeValidUntil,
		lease.queueDeadlineAt,
		lease.sandboxPricing
			? toJsonString(SandboxPricingSchema, lease.sandboxPricing)
			: "",
		lease.sandboxReservedAllowance
			? toJsonString(SandboxAllowanceSchema, lease.sandboxReservedAllowance)
			: "",
	]);
}

export function ciParentReleaseEvidenceRef(
	lease: Lease,
	receipt: BudgetReservation,
	evidenceRef: string,
): string {
	const [payer, ...otherPayers] = receipt.providerAccounts;
	const unused =
		receipt.status === "released" &&
		!receipt.executionDigest &&
		receipt.actualMicros === 0;
	const exactReservation =
		receipt.reservationId === ciReservationId(lease) &&
		receipt.requestDigest === ciRequestDigest(lease) &&
		receipt.financialPlanHash === ciFinancialPlanHash(lease);
	const exactFunding =
		receipt.reservedMicros === lease.reservedPaidMicros &&
		otherPayers.length === 0 &&
		payer?.providerAccountId === ciPayerId(lease) &&
		payer.liabilityMicros === lease.reservedPaidMicros;
	const exactBudget =
		receipt.identity?.tenantId === lease.budgetTenantId &&
		receipt.identity.budgetId === lease.budgetId &&
		receipt.identity.periodId === lease.budgetPeriodId &&
		receipt.identity.policyRevision === lease.budgetPolicyRevision;
	const recorded =
		Number.isSafeInteger(receipt.ledgerSeq) && receipt.ledgerSeq > 0;
	const verified =
		evidenceRef.trim() !== "" &&
		receipt.usageEvidenceRef === evidenceRef &&
		receipt.sourceStoppedEvidenceRef === evidenceRef;
	if (
		!unused ||
		!exactReservation ||
		!exactFunding ||
		!exactBudget ||
		!recorded ||
		!verified
	)
		throw new Error("positive exact parent release receipt required");
	return `ci-parent-release:${receipt.reservationId}:${receipt.ledgerSeq}`;
}

export function assertCiParentSettlement(
	lease: Lease,
	receipt: BudgetReservation,
	evidence: BudgetSettlementEvidence,
): void {
	if (
		receipt.status !== "settled" ||
		receipt.reservationId !== ciReservationId(lease) ||
		receipt.requestDigest !== ciRequestDigest(lease) ||
		receipt.financialPlanHash !== ciFinancialPlanHash(lease) ||
		receipt.executionDigest !== ciExecutionDigest(lease) ||
		!Number.isSafeInteger(receipt.ledgerSeq) ||
		receipt.ledgerSeq <= 0 ||
		receipt.actualMicros !== lease.paidMicros ||
		receipt.identity?.tenantId !== lease.budgetTenantId ||
		receipt.identity.budgetId !== lease.budgetId ||
		receipt.identity.periodId !== lease.budgetPeriodId ||
		receipt.identity.policyRevision !== lease.budgetPolicyRevision ||
		receipt.usageEvidenceRef !== evidence.usageEvidenceRef ||
		receipt.sourceStoppedEvidenceRef !== evidence.sourceStoppedEvidenceRef
	)
		throw new Error("positive exact parent settlement receipt required");
}

function readConfigurationState(
	detail: string,
): ConfigurationState & { configuration: Configuration } {
	const { configuration, ...envelope } = fromJsonString(
		ConfigurationStateSchema,
		detail,
	);
	if (!configuration)
		throw new Error("missing configuration in CI financial history");
	return { ...envelope, configuration };
}

function historicalBudgetIdentity(account: Account) {
	const common = ciBudgetPolicy(account);
	return common
		? {
				budgetTenantId: common.tenantId,
				budgetId: common.budgetId,
				budgetPeriodId: common.periodId,
				budgetPolicyRevision: String(common.revision),
				budgetPolicyDigest: ciBudgetPolicyJson(account.budgetPolicy),
			}
		: { budgetId: "" };
}

function earlierQueueInstant(left: string, right: string): boolean | undefined {
	const order = compareCiUsageInstants(left, right);
	return order === undefined ? undefined : order < 0;
}

function earliestCiReceipt(
	observedAt: string,
	receipts: readonly string[],
): string {
	let earliest = observedAt;
	for (const receipt of receipts) {
		const earlier = earlierQueueInstant(receipt, earliest);
		if (earlier === undefined) throw new Error("invalid queue receipt time");
		if (earlier) earliest = receipt;
	}
	return earliest;
}

export function ciQueueDeadlineOpen(deadline: string, at: string): boolean {
	return !deadline || earlierQueueInstant(at, deadline) === true;
}

export function pinCiQueueDeadline(
	job: Job,
	firstSeenAt: string,
	account?: Account,
	previousDeadlines: readonly string[] = [],
): Job {
	const pinned = clone(JobSchema, job);
	pinned.queueDeadlineAt = ciQueueDeadlineAt(firstSeenAt, account, [
		job.queueDeadlineAt,
		...previousDeadlines,
	]);
	return pinned;
}

function ciQueueDeadlineAt(
	first: string,
	account: Account | undefined,
	deadlines: readonly string[],
): string {
	const bound = account && ciQueueBudgetMs(account);
	if (compareCiUsageInstants(first, first) === undefined)
		throw new Error("invalid queue receipt time");
	let earliest = "";
	if (bound !== undefined) {
		const policyEnd = shiftCiUsageInstant(first, bound);
		if (!policyEnd) throw new Error("unsafe queue deadline");
		earliest = policyEnd;
	}
	for (const deadline of deadlines) {
		if (!deadline) continue;
		const cutoff = shiftCiUsageInstant(deadline, 0);
		if (!cutoff) throw new Error("invalid queue deadline");
		if (!earliest || ciUsageAtOrBefore(cutoff, earliest)) earliest = cutoff;
	}
	return earliest;
}

export function leaseRunAttempt(lease: Lease): number {
	return lease.pipelineId
		? lease.budgetAdmissionAttempt
		: lease.runAttempt + lease.budgetAdmissionAttempt - 1;
}

/** Measured CI-local context; financial bounds are independently supplied by the parent hook. */
export function ciLeasePolicyMeasurements(
	lease: Lease,
	leases: readonly Lease[],
	queueDurationMs: number,
): BudgetPolicyEvaluationContext["measurements"] {
	const active = leases.filter(
		(entry) =>
			entry.id !== lease.id &&
			ACTIVE_STATES.has(entry.state) &&
			(lease.budgetId
				? entry.budgetTenantId === lease.budgetTenantId &&
					entry.budgetId === lease.budgetId &&
					entry.budgetPeriodId === lease.budgetPeriodId
				: entry.accountId === lease.accountId),
	);
	return [
		{ key: "work.concurrent", unit: "count", value: active.length + 1 },
		{
			key: "work.duration",
			unit: "ms",
			value:
				lease.reservedMinutes * 60000 +
				(lease.sandboxPricing?.proxyVmRequired
					? lease.sandboxPricing.proxyVmExtraMs
					: 0),
		},
		{ key: "ci.queue.duration", unit: "ms", value: queueDurationMs },
		{
			key: "ci.attempts",
			unit: "count",
			value: leaseRunAttempt(lease),
		},
	];
}

/** A trusted publisher confirms an existing conservative, zero-credit rate. */
export interface RateReattestation {
	accountId: string;
	offerId: string;
	checkedAt: string;
	validUntil: string;
	sourceUrl: string;
}

/** A journal row as the event it stores and its position. */
function sequenced(row: Record<string, SqliteOutputValue>): SequencedCiEvent {
	return create(SequencedCiEventSchema, {
		seq: z.number().int().parse(row.seq),
		event: fromJsonString(CiEventSchema, z.string().parse(row.body)),
	});
}

function validatePolicyControlRecord(
	providers: CiProviderRegistry,
	key: string,
	accountId: string,
	bodyJson: string,
): void {
	if (
		key !== `ci-policy:${accountId}` ||
		parseCiPolicy(bodyJson, providers).accountId !== accountId
	)
		throw new Error("control record belongs to another account");
}

const ACCOUNT_EVENTS =
	"SELECT seq, body FROM events INDEXED BY events_account_seq WHERE json_extract(body,'$.accountId')=?";

/** Single-writer partition. Events and their materialized lease view commit together. */
export class LeaseStore {
	private readonly db: SqliteConnection;
	private transactionDepth = 0;
	private savepointSequence = 0;
	constructor(
		path: string,
		database?: SqliteConnection,
		private readonly options: {
			sharedBudget?: CiSharedBudgetHooks;
			providers: CiProviderRegistry;
		} = { providers: new Map() },
	) {
		this.db = database ?? openSqlite(path);
		this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
   CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY, body TEXT NOT NULL);
   CREATE INDEX IF NOT EXISTS events_account_seq ON events(json_extract(body,'$.accountId'), seq);
   CREATE TABLE IF NOT EXISTS leases (id TEXT PRIMARY KEY, job_key TEXT NOT NULL, body TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS terminal_jobs (job_key TEXT PRIMARY KEY);
   CREATE TABLE IF NOT EXISTS assigned_jobs (job_key TEXT PRIMARY KEY, lease_id TEXT NOT NULL, version TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS pending_jobs (job_key TEXT PRIMARY KEY, body TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS configuration_state (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS control_records (key TEXT PRIMARY KEY, body TEXT NOT NULL);`);
	}
	close(): void {
		this.db.close();
	}
	/** Run `fn` in this partition's write transaction (nested calls become savepoints). */
	atomic<T>(fn: () => T): T {
		return this.transaction(fn);
	}
	private transaction<T>(fn: () => T): T {
		const nested = this.transactionDepth > 0;
		const savepoint = `hobo_ci_${++this.savepointSequence}`;
		this.db.exec(nested ? `SAVEPOINT ${savepoint}` : "BEGIN IMMEDIATE");
		this.transactionDepth++;
		try {
			const result = fn();
			this.db.exec(nested ? `RELEASE SAVEPOINT ${savepoint}` : "COMMIT");
			return result;
		} catch (error) {
			if (nested) {
				this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
				this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
			} else this.db.exec("ROLLBACK");
			throw error;
		} finally {
			this.transactionDepth--;
		}
	}
	all(): Lease[] {
		return this.db
			.prepare("SELECT body FROM leases ORDER BY id")
			.all()
			.map((row) => fromJsonString(LeaseSchema, z.string().parse(row.body)));
	}
	get(id: string): Lease | undefined {
		const row = this.db.prepare("SELECT body FROM leases WHERE id=?").get(id);
		return row
			? fromJsonString(LeaseSchema, z.string().parse(row.body))
			: undefined;
	}
	events() {
		return this.db
			.prepare("SELECT body FROM events ORDER BY seq")
			.all()
			.map((row) => fromJsonString(CiEventSchema, z.string().parse(row.body)));
	}
	/**
	 * An account's events after a journal position, oldest first; without a
	 * position, its newest ones. `seq` is the journal's own key, so a position
	 * handed back as `after` never skips or repeats an event.
	 *
	 * The statement names the account index it reads through, so the read
	 * touches the account's own events and nothing of any other account's,
	 * however long the journal is. Left to choose, SQLite could walk the whole
	 * journal, which stops this single-threaded store, and its host, for as
	 * long as the journal is long; without the index the read fails instead.
	 */
	eventsSince(cursor: EventCursor): CiEventPage {
		const { accountId, after, limit } = eventCursorBounds(cursor);
		// One more than the page holds, to say whether the account has more.
		const rows =
			after === undefined
				? this.db
						.prepare(`${ACCOUNT_EVENTS} ORDER BY seq DESC LIMIT ?`)
						.all(accountId, limit + 1)
						.reverse()
				: this.db
						.prepare(`${ACCOUNT_EVENTS} AND seq>? ORDER BY seq LIMIT ?`)
						.all(accountId, after, limit + 1);
		return accountEventPage(rows.map(sequenced), cursor);
	}
	/** The journal's newest position; zero while it is empty. */
	journalHead(): number {
		const row = this.db
			.prepare("SELECT coalesce(max(seq),0) AS head FROM events")
			.get();
		return z.object({ head: z.number().int() }).parse(row).head;
	}
	/** The account whose connection holds this job's repository right now. */
	private jobOwner(job: Job): string {
		return jobAccountId(
			this.configuration()?.configuration.connections ?? [],
			job,
		);
	}
	configuration():
		| (ConfigurationState & { configuration: Configuration })
		| undefined {
		const row = this.db
			.prepare("SELECT body FROM configuration_state WHERE id=1")
			.get();
		return row ? readConfigurationState(z.string().parse(row.body)) : undefined;
	}
	private validateFinancialHistory(configuration: Configuration): void {
		const history = this.events()
			.filter((event) => event.type === "ci.ConfigurationChanged")
			.map((event) => readConfigurationState(event.detail).configuration);
		const previousAccounts = history.at(-1)?.accounts ?? [];
		const leases = this.all();
		for (const account of configuration.accounts) {
			const identity = historicalBudgetIdentity(account);
			const budgetHistory = history.flatMap((state) =>
				state.accounts
					.map((old) => historicalBudgetIdentity(old))
					.filter(
						(old) =>
							identity.budgetId !== "" &&
							old.budgetId === identity.budgetId &&
							old.budgetTenantId === identity.budgetTenantId,
					),
			);
			const latestBudget = budgetHistory.at(-1);
			for (const old of budgetHistory) {
				if (
					old.budgetPolicyRevision === identity.budgetPolicyRevision &&
					old.budgetPolicyDigest !== identity.budgetPolicyDigest
				)
					throw new Error(
						"budget policy revision already binds different content",
					);
				if (
					latestBudget &&
					old.budgetPeriodId === identity.budgetPeriodId &&
					latestBudget.budgetPeriodId !== identity.budgetPeriodId
				)
					throw new Error("retired budget period cannot reactivate");
				if (
					latestBudget &&
					old.budgetPolicyRevision === identity.budgetPolicyRevision &&
					latestBudget.budgetPolicyRevision !== identity.budgetPolicyRevision
				)
					throw new Error("retired budget policy revision cannot reactivate");
			}
			for (const state of history)
				for (const old of state.accounts) {
					const oldIdentity = historicalBudgetIdentity(old);
					const sameBudget =
						identity.budgetId !== "" &&
						identity.budgetId === oldIdentity.budgetId &&
						identity.budgetTenantId === oldIdentity.budgetTenantId;
					const samePeriod = sameBudget
						? identity.budgetPeriodId === oldIdentity.budgetPeriodId
						: account.id === old.id &&
							identity.budgetId === oldIdentity.budgetId;
					if (
						account.id === old.id &&
						oldIdentity.budgetId &&
						(oldIdentity.budgetId !== identity.budgetId ||
							oldIdentity.budgetTenantId !== identity.budgetTenantId)
					)
						throw new Error(
							"durable common budget authority cannot be removed or rebound to reset history",
						);
					if (account.id === old.id || sameBudget) {
						if (samePeriod && account.spentMicros < old.spentMicros)
							throw new Error(
								"account spending watermark cannot decrease within a budget period",
							);
						if (
							!samePeriod &&
							leases.some(
								(lease) =>
									(ACTIVE_STATES.has(lease.state) ||
										(lease.budgetId &&
											((lease.state === "cancelled" &&
												!lease.budgetReleaseEvidenceRef) ||
												(lease.state === "completed" &&
													lease.usageProvenance !== "provider-final")))) &&
									(oldIdentity.budgetId
										? lease.budgetId === oldIdentity.budgetId &&
											lease.budgetTenantId === oldIdentity.budgetTenantId &&
											lease.budgetPeriodId === oldIdentity.budgetPeriodId
										: lease.accountId === old.id && !lease.budgetId),
							)
						)
							throw new Error(
								"budget period cannot reset while liabilities remain active",
							);
						if (
							old.usageObservedAt &&
							!ciUsageAtOrBefore(old.usageObservedAt, account.usageObservedAt)
						)
							throw new Error(
								"historical account usage watermark cannot move backwards",
							);
						if (
							old.usageObservedAt &&
							compareCiUsageInstants(
								account.usageObservedAt,
								old.usageObservedAt,
							) === 0 &&
							account.spentMicros !== old.spentMicros
						)
							throw new Error(
								"account usage facts require a newer observation",
							);
					}
					for (const offer of account.offers)
						for (const oldOffer of old.offers) {
							if (
								offer.provider !== oldOffer.provider ||
								offer.providerAccountId !== oldOffer.providerAccountId
							)
								continue;
							const sameNativePeriod =
								samePeriod || (!identity.budgetId && !oldIdentity.budgetId);
							const nativeLeases = leases.filter(
								(lease) =>
									lease.provider === offer.provider &&
									lease.providerAccountId === offer.providerAccountId,
							);
							if (
								sameNativePeriod &&
								(offer.spentMicros < oldOffer.spentMicros ||
									(account.id !== old.id &&
										account.spentMicros < old.spentMicros))
							)
								throw new Error(
									"provider spending watermark cannot decrease within a budget period",
								);
							const previousOffer = previousAccounts
								.find((entry) => entry.id === account.id)
								?.offers.find((entry) => entry.id === offer.id);
							if (
								previousOffer?.provider !== offer.provider ||
								previousOffer.providerAccountId !== offer.providerAccountId
							) {
								if (
									(compareCiUsageInstants(
										offer.observedAt,
										oldOffer.observedAt,
									) ?? 0) <= 0 ||
									nativeLeases.some(
										(lease) =>
											!ciUsageAtOrBefore(
												lease.usageCompletedAt ||
													lease.settledAt ||
													lease.createdAt,
												offer.observedAt,
											),
									)
								)
									throw new Error(
										"provider identity rename or revival requires a new native usage observation covering history",
									);
							}
						}
				}
		}
	}
	/** Compare-and-swap platform policy, with its audit event in the lease partition. */
	configure(
		configuration: Configuration,
		expectedRevision: number,
		at: string,
	): ConfigurationState {
		return this.transaction(() => {
			if (!validFinancialTime(at))
				throw new Error("invalid configuration timestamp");
			const previous = this.configuration();
			if ((previous?.revision ?? 0) !== expectedRevision)
				throw new Error("configuration revision conflict");

			if (expectedRevision === 0xffff_ffff)
				throw new Error("invalid configuration revision");
			const parsed = parseConfiguration(
				toJsonString(ConfigurationSchema, configuration),
				this.options.providers,
			);
			this.validateFinancialHistory(parsed);
			for (const old of previous?.configuration.accounts ?? []) {
				const next = parsed.accounts.find((account) => account.id === old.id);
				for (const [key, cycle] of Object.entries(old.routingSignalCycles)) {
					const nextCycle = next?.routingSignalCycles[key] ?? 0;
					const nextCrossed = next?.routingSignalCrossed[key];
					if (nextCycle < cycle)
						throw new Error("routing signal watermark cannot move backwards");

					const oddEdges = (nextCycle - cycle) % 2 === 1;
					const changed = nextCrossed !== old.routingSignalCrossed[key];
					if (oddEdges !== changed)
						throw new Error(
							"routing signal state change requires a newer cycle with an odd number of edges",
						);
				}
			}
			for (const account of parsed.accounts) {
				if (
					account.usageObservedAt &&
					!ciUsageAtOrBefore(account.usageObservedAt, at)
				)
					throw new Error("future account usage snapshot");
				const old = previous?.configuration.accounts.find(
					(entry) => entry.id === account.id,
				);
				for (const offer of account.offers) {
					const oldOffer = old?.offers.find((entry) => entry.id === offer.id);
					if (!ciUsageAtOrBefore(offer.observedAt, at))
						throw new Error("future provider usage snapshot");
					if (
						oldOffer &&
						compareCiUsageInstants(offer.observedAt, oldOffer.observedAt) ===
							0 &&
						(offer.freeMinutes !== oldOffer.freeMinutes ||
							offer.priceMicrosPerMinute !== oldOffer.priceMicrosPerMinute ||
							offer.spentMicros !== oldOffer.spentMicros ||
							compareCiUsageInstants(offer.validUntil, oldOffer.validUntil) !==
								0 ||
							offer.sourceUrl !== oldOffer.sourceUrl ||
							!preservesObservedSandboxPricing(
								oldOffer.sandboxPricing,
								offer.sandboxPricing,
							) ||
							(oldOffer.sandboxAllowance
								? toJsonString(
										SandboxAllowanceSchema,
										oldOffer.sandboxAllowance,
									)
								: "") !==
								(offer.sandboxAllowance
									? toJsonString(SandboxAllowanceSchema, offer.sandboxAllowance)
									: ""))
					)
						throw new Error("provider usage facts require a newer observation");
					if (
						oldOffer &&
						!ciUsageAtOrBefore(oldOffer.observedAt, offer.observedAt)
					)
						throw new Error("provider usage snapshot cannot move backwards");
				}
			}
			for (const lease of this.all().filter((entry) =>
				ACTIVE_STATES.has(entry.state),
			)) {
				const nextAccount = parsed.accounts.find(
					(entry) => entry.id === lease.accountId,
				);
				const nextOffer = nextAccount?.offers.find(
					(entry) => entry.id === lease.offerId,
				);
				if (
					!nextOffer ||
					nextOffer.provider !== lease.provider ||
					nextOffer.providerAccountId !== lease.providerAccountId ||
					nextOffer.runsOn !== lease.runsOn
				)
					throw new Error("active lease prevents provider identity change");
				if (!lease.pipelineId) {
					const old = previous?.configuration.connections.find(
						(entry) => entry.repositoryId === lease.repositoryId,
					);
					const next = parsed.connections.find(
						(entry) => entry.repositoryId === lease.repositoryId,
					);
					if (
						!next ||
						next.accountId !== lease.accountId ||
						next.repository.toLowerCase() !== lease.repository.toLowerCase() ||
						next.installationId !== lease.installationId ||
						(old &&
							(old.bridgeWorkflow !== next.bridgeWorkflow ||
								old.bridgeSha !== next.bridgeSha ||
								old.bridgeRef !== next.bridgeRef ||
								old.runnerGroupId !== next.runnerGroupId ||
								old.dispatcherActorId !== next.dispatcherActorId ||
								old.publicRepositoryAcknowledged !==
									next.publicRepositoryAcknowledged ||
								(!old.allowAllPullRequests && next.allowAllPullRequests) ||
								next.allowedEvents.some(
									(event) => !old.allowedEvents.includes(event),
								) ||
								next.allowedRefs.some((ref) => !old.allowedRefs.includes(ref))))
					)
						throw new Error("active lease prevents repository binding change");
				}
			}
			const state = create(ConfigurationStateSchema, {
				revision: expectedRevision + 1,
				configuration: parsed,
				updatedAt: at,
			});
			const detail = toJsonString(ConfigurationStateSchema, state);
			this.db.prepare("INSERT INTO events(body) VALUES (?)").run(
				toJsonString(
					CiEventSchema,
					create(CiEventSchema, {
						type: "ci.ConfigurationChanged",
						at,
						detail,
					}),
				),
			);
			this.db
				.prepare(
					"INSERT INTO configuration_state(id,body) VALUES (1,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body",
				)
				.run(detail);
			return state;
		});
	}
	/** Commit account settings and desired intent in one revision-fenced transaction. */
	configureWithRecord(
		configuration: Configuration,
		expectedRevision: number,
		at: string,
		key: string,
		accountId: string,
		bodyJson: string,
	): ConfigurationState {
		return this.transaction(() => {
			const state = this.configure(configuration, expectedRevision, at);
			this.putControlRecord(key, accountId, bodyJson, at);
			return state;
		});
	}
	/** Renew only rate evidence; never advance the financial usage watermark. */
	reattestRate(
		input: RateReattestation,
		expectedRevision: number,
		at: string,
	): ConfigurationState {
		return this.transaction(() => {
			const previous = this.configuration();
			if ((previous?.revision ?? 0) !== expectedRevision)
				throw new Error("configuration revision conflict");

			if (!previous?.revision || expectedRevision === 0xffff_ffff)
				throw new Error("invalid configuration revision");
			if (
				!ciUsageAtOrBefore(input.checkedAt, at) ||
				!ciUsageAtOrBefore(at, input.checkedAt, -5 * 60_000) ||
				!ciUsageAtOrBefore(
					input.validUntil,
					input.checkedAt,
					-24 * 60 * 60_000,
				) ||
				ciUsageAtOrBefore(input.validUntil, at)
			)
				throw new Error("invalid rate attestation time");
			const config = clone(ConfigurationSchema, previous.configuration);
			const account = config.accounts.find(
				(entry) => entry.id === input.accountId,
			);
			const offer = account?.offers.find((entry) => entry.id === input.offerId);

			if (
				!offer ||
				this.options.providers.get(offer.provider)?.settlement !== "native" ||
				offer.backend !== "sandbox" ||
				!offer.sandboxPricing ||
				offer.freeMinutes !== 0 ||
				offer.sandboxAllowance !== undefined ||
				offer.sourceUrl !== input.sourceUrl ||
				ciUsageAtOrBefore(input.validUntil, offer.validUntil)
			)
				throw new Error("invalid rate attestation offer");
			const oldValidUntil = offer.validUntil;
			offer.validUntil = input.validUntil;
			const parsed = parseConfiguration(
				toJsonString(ConfigurationSchema, config),
				this.options.providers,
			);
			const state = create(ConfigurationStateSchema, {
				revision: expectedRevision + 1,
				configuration: parsed,
				updatedAt: at,
			});
			const detail = toJsonString(ConfigurationStateSchema, state);
			this.db.prepare("INSERT INTO events(body) VALUES (?)").run(
				toJsonString(
					CiEventSchema,
					create(CiEventSchema, {
						type: "ci.ConfigurationChanged",
						at,
						detail,
					}),
				),
			);
			this.db.prepare("INSERT INTO events(body) VALUES (?)").run(
				toJsonString(
					CiEventSchema,
					create(CiEventSchema, {
						type: "ci.RateReattested",
						at,
						accountId: input.accountId,
						detail: JSON.stringify({
							offerId: input.offerId,
							sourceUrl: input.sourceUrl,
							checkedAt: input.checkedAt,
							oldValidUntil,
							validUntil: input.validUntil,
						}),
					}),
				),
			);
			this.db
				.prepare(
					"INSERT INTO configuration_state(id,body) VALUES (1,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body",
				)
				.run(detail);
			return state;
		});
	}
	controlRecord(key: string): ControlRecord | undefined {
		const row = this.db
			.prepare("SELECT body FROM control_records WHERE key=?")
			.get(key);
		if (!row) return undefined;
		const record = fromJsonString(
			ControlRecordSchema,
			z.string().parse(row.body),
		);
		if (key.startsWith("ci-policy:")) {
			if (record.key !== key) throw new Error("control record key mismatch");
			validatePolicyControlRecord(
				this.options.providers,
				key,
				record.accountId,
				record.bodyJson,
			);
		}
		return record;
	}
	putControlRecord(
		key: string,
		accountId: string,
		bodyJson: string,
		at: string,
	): void {
		if (
			!/^[A-Za-z0-9:_-]{1,200}$/.test(key) ||
			!/^[A-Za-z0-9_-]{1,80}$/.test(accountId) ||
			Buffer.byteLength(bodyJson) > 1024 * 1024
		)
			throw new Error("invalid control record");
		if (key.startsWith("ci-policy:")) {
			validatePolicyControlRecord(
				this.options.providers,
				key,
				accountId,
				bodyJson,
			);
		} else {
			z.record(z.string(), z.json()).parse(JSON.parse(bodyJson));
		}
		this.transaction(() => {
			const old = this.controlRecord(key);
			if (old && old.accountId !== accountId)
				throw new Error("control record belongs to another account");
			const detail = toJsonString(
				ControlRecordSchema,
				create(ControlRecordSchema, {
					key,
					accountId,
					bodyJson,
					updatedAt: at,
				}),
			);
			this.db.prepare("INSERT INTO events(body) VALUES (?)").run(
				toJsonString(
					CiEventSchema,
					create(CiEventSchema, {
						type: "ci.ControlRecordUpdated",
						at,
						accountId,
						detail,
					}),
				),
			);
			this.db
				.prepare(
					"INSERT INTO control_records(key,body) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET body=excluded.body",
				)
				.run(key, detail);
		});
	}
	private leaseKey(lease: Lease): string {
		return lease.pipelineId
			? `pipeline:${lease.accountId}:${lease.pipelineId}`
			: `${lease.repositoryId}:${lease.jobId}:${lease.runAttempt}`;
	}
	reservePipeline(
		account: Account,
		pipeline: Pipeline,
		offerIds: readonly string[],
		at: string,
	): Lease | undefined {
		return this.transaction(() => {
			const configuration = this.configuration()?.configuration;
			const current = configuration
				? configuration.accounts.find((entry) => entry.id === account.id)
				: account;
			if (!current) return undefined;
			const desired = this.controlRecord(`ci-policy:${current.id}`);
			const effective = desired
				? effectiveCiAccount(
						current,
						parseCiPolicy(desired.bodyJson, this.options.providers),
					)
				: current;
			const authority = ciBudgetPolicy(effective)
				? this.options.sharedBudget
				: null;
			if (authority === undefined) return undefined;
			if (
				pipeline.accountId !== effective.id ||
				pipeline.timeoutSeconds > effective.maxRuntimeMinutes * 60
			)
				throw new Error("pipeline scope or timeout exceeds account policy");
			const leases = this.all();
			const digest = pipelineInputDigest(pipeline);
			const previous = leases.filter(
				(lease) =>
					lease.accountId === account.id && lease.pipelineId === pipeline.id,
			);
			if (previous.some((lease) => lease.pipelineDigest !== digest))
				throw new Error("pipeline id already used for different input");
			const existing = previous.find(
				(lease) =>
					ACTIVE_STATES.has(lease.state) || lease.state === "completed",
			);
			if (existing) return existing;
			const observedAt = Date.parse(at);
			const firstReceipt = earliestCiReceipt(
				at,
				previous.map((lease) => lease.createdAt),
			);
			const queueDurationMs = observedAt - Date.parse(firstReceipt);
			const queueDeadlineAt = ciQueueDeadlineAt(
				firstReceipt,
				effective,
				previous.map((lease) => lease.queueDeadlineAt),
			);
			if (!ciQueueDeadlineOpen(queueDeadlineAt, at)) return undefined;
			const blockedOfferIds = new Set<string>();
			while (blockedOfferIds.size < effective.offers.length) {
				const selected = route(
					{
						...effective,
						maxRuntimeMinutes: Math.ceil(pipeline.timeoutSeconds / 60),
						offers: effective.offers.map((offer) => ({
							...offer,
							enabled:
								offer.enabled &&
								!blockedOfferIds.has(offer.id) &&
								offerIds.includes(offer.id),
						})),
					},
					leases,
					at,
					{
						providers: this.options.providers,
						phase: authority ? "plan" : "admit",
						attempt: previous.length + 1,
						queueDurationMs,
					},
				);
				if (!selected) return undefined;
				const lease = create(LeaseSchema, {
					id: randomUUID(),
					accountId: account.id,
					pipelineId: pipeline.id,
					pipelineDigest: digest,
					budgetAdmissionAttempt: previous.length + 1,
					queueDeadlineAt,
					runAttempt: previous.length + 1,
					offerId: selected.offer.id,
					provider: selected.offer.provider,
					providerAccountId: selected.offer.providerAccountId,
					runsOn: selected.offer.runsOn,
					...ciBudgetIdentity(effective, at),
					state: "reserved",
					reservedMinutes: selected.minutes,
					reservedFreeMinutes: selected.freeMinutes,
					reservedPaidMicros: selected.paidMicros,
					priceMicrosPerMinute: selected.offer.priceMicrosPerMinute,
					freeValidUntil: selected.offer.validUntil,
					createdAt: at,
				});
				if (authority)
					try {
						authority.reserve(
							lease,
							ciLeasePolicyMeasurements(lease, leases, queueDurationMs),
						);
					} catch (error) {
						if (error instanceof BudgetAdmissionDeniedError) {
							blockedOfferIds.add(selected.offer.id);
							continue;
						}
						throw error;
					}
				this.append(lease, "ci.LeaseReserved", at);
				return lease;
			}
			return undefined;
		});
	}
	/** Re-admit the exact held offer against durable policy immediately before allocation. */
	authorizePipelineStart(
		id: string,
		account: Account,
		pipeline: Pipeline,
		at: string,
		phase: "before-open" | "native-mutation" = "before-open",
	): boolean {
		return this.transaction(() => {
			const lease = this.get(id);
			if (
				!lease ||
				!["reserved", "running"].includes(lease.state) ||
				lease.accountId !== account.id ||
				lease.pipelineDigest !== pipelineInputDigest(pipeline)
			)
				return false;
			const configuration = this.configuration()?.configuration;
			const current = configuration
				? configuration.accounts.find((entry) => entry.id === account.id)
				: account;
			const desired = current && this.controlRecord(`ci-policy:${current.id}`);
			const effective =
				current &&
				(desired
					? effectiveCiAccount(
							current,
							parseCiPolicy(desired.bodyJson, this.options.providers),
						)
					: current);
			const identity = effective && ciBudgetIdentity(effective, at);
			const selected =
				effective &&
				ciQueueDeadlineOpen(lease.queueDeadlineAt, at) &&
				pipeline.accountId === effective.id &&
				pipeline.timeoutSeconds <= effective.maxRuntimeMinutes * 60
					? route(
							{
								...effective,
								maxRuntimeMinutes: Math.ceil(pipeline.timeoutSeconds / 60),
								offers: effective.offers.map((offer) => ({
									...offer,
									enabled:
										offer.enabled &&
										offer.id === lease.offerId &&
										offer.provider === lease.provider &&
										offer.providerAccountId === lease.providerAccountId &&
										offer.runsOn === lease.runsOn,
								})),
							},
							this.all().filter((entry) => entry.id !== lease.id),
							at,
							{
								providers: this.options.providers,
								phase: this.options.sharedBudget ? "plan" : "admit",
								attempt: leaseRunAttempt(lease),
								queueDurationMs: this.pipelineQueueDurationMs(lease, at),
							},
						)
					: undefined;
			if (
				selected &&
				identity &&
				identity.budgetTenantId === lease.budgetTenantId &&
				identity.budgetId === lease.budgetId &&
				identity.budgetPeriodId === lease.budgetPeriodId &&
				identity.budgetPolicyRevision === lease.budgetPolicyRevision &&
				identity.budgetPolicyDigest === lease.budgetPolicyDigest &&
				selected.paidMicros <= lease.reservedPaidMicros &&
				selected.freeMinutes >= lease.reservedFreeMinutes &&
				selected.offer.priceMicrosPerMinute === lease.priceMicrosPerMinute &&
				compareCiUsageInstants(
					selected.offer.validUntil,
					lease.freeValidUntil,
				) === 0
			) {
				if (lease.budgetId) {
					if (!this.options.sharedBudget) return false;
					this.options.sharedBudget.claim(
						lease,
						ciLeasePolicyMeasurements(
							lease,
							this.all(),
							this.pipelineQueueDurationMs(lease, at),
						),
					);
				}
				return true;
			}
			lease.state =
				phase === "native-mutation" || lease.externalOperationId
					? "uncertain"
					: "cancelled";
			if (lease.state === "uncertain" && lease.budgetId)
				this.options.sharedBudget?.uncertain(lease);
			this.append(lease, "ci.AdmissionRevoked", at);
			return false;
		});
	}
	private append(lease: Lease, type: string, at: string): void {
		const body = toJsonString(LeaseSchema, lease);
		this.db.prepare("INSERT INTO events(body) VALUES (?)").run(
			toJsonString(
				CiEventSchema,
				create(CiEventSchema, {
					type,
					at,
					accountId: lease.accountId,
					leaseId: lease.id,
					detail: body,
				}),
			),
		);
		this.db
			.prepare(
				"INSERT INTO leases(id, job_key, body) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET body=excluded.body",
			)
			.run(lease.id, this.leaseKey(lease), body);
	}

	reserve(account: Account, job: Job, at: string): Lease | undefined {
		if (job.isolatedRequired) return undefined;
		return this.transaction(() => {
			const configuration = this.configuration()?.configuration;
			let current = account;
			if (configuration) {
				const binding = configuration.connections.find(
					(entry) => entry.repositoryId === job.repositoryId,
				);
				if (
					!binding ||
					binding.isolatedOnly ||
					binding.installationId !== job.installationId ||
					binding.repository.toLowerCase() !== job.repository.toLowerCase()
				)
					return undefined;
				const owner = configuration.accounts.find(
					(entry) => entry.id === account.id,
				);
				if (!owner || owner.id !== binding.accountId) return undefined;
				current = owner;
			}
			const desired = this.controlRecord(`ci-policy:${current.id}`);
			const effective = desired
				? effectiveCiAccount(
						current,
						parseCiPolicy(desired.bodyJson, this.options.providers),
					)
				: current;

			const authority = ciBudgetPolicy(effective)
				? this.options.sharedBudget
				: null;
			if (authority === undefined) return undefined;
			const {
				demand,
				allLeases: leases,
				leases: previous,
				durationMs: queueDurationMs,
			} = this.queueHistory(job, at, effective);
			if (!ciQueueDeadlineOpen(demand.queueDeadlineAt, at)) {
				this.expireQueued(demand, at);
				return undefined;
			}
			const key = `${job.repositoryId}:${job.id}:${job.runAttempt}`;
			if (
				this.db
					.prepare("SELECT 1 FROM terminal_jobs WHERE job_key=?")
					.get(key) ||
				this.db.prepare("SELECT 1 FROM assigned_jobs WHERE job_key=?").get(key)
			)
				return undefined;
			const existing = previous.find(
				(lease) =>
					ACTIVE_STATES.has(lease.state) &&
					(lease.actualJobId === 0 || lease.actualJobId === job.id),
			);
			if (existing) return existing;
			const blockedOfferIds = new Set<string>();
			while (blockedOfferIds.size < effective.offers.length) {
				const selected = route(
					{
						...effective,
						offers: effective.offers.map((offer) => ({
							...offer,
							enabled:
								offer.enabled &&
								!blockedOfferIds.has(offer.id) &&
								this.options.providers
									.get(offer.provider)
									?.workflowBridge(offer) === true,
						})),
					},
					leases,
					at,
					{
						providers: this.options.providers,
						phase: authority ? "plan" : "admit",
						attempt: job.runAttempt + previous.length,
						queueDurationMs,
					},
				);
				if (!selected) return undefined;
				const id = randomUUID();
				const lease = create(LeaseSchema, {
					id,
					budgetAdmissionAttempt: previous.length + 1,
					accountId: account.id,
					offerId: selected.offer.id,
					provider: selected.offer.provider,
					providerAccountId: selected.offer.providerAccountId,
					runsOn: selected.offer.runsOn,
					...ciBudgetIdentity(effective, at),
					queueDeadlineAt: demand.queueDeadlineAt,
					jobId: job.id,
					originalRunId: job.runId,
					runAttempt: job.runAttempt,
					repositoryId: job.repositoryId,
					repository: job.repository,
					installationId: job.installationId,
					jobName: job.name,
					memoryClass: job.memoryClass,
					memoryMb: job.memoryMb,
					state: "reserved",
					priceMicrosPerMinute: selected.offer.priceMicrosPerMinute,
					freeValidUntil: selected.offer.validUntil,
					reservedMinutes: selected.minutes,
					reservedFreeMinutes: selected.freeMinutes,
					reservedPaidMicros: selected.paidMicros,
					runnerName: `hobo-${id}`,
					createdAt: at,
				});
				if (authority)
					try {
						authority.reserve(
							lease,
							ciLeasePolicyMeasurements(lease, leases, queueDurationMs),
						);
					} catch (error) {
						if (error instanceof BudgetAdmissionDeniedError) {
							blockedOfferIds.add(selected.offer.id);
							continue;
						}
						throw error;
					}
				this.append(lease, "ci.LeaseReserved", at);
				this.db.prepare("DELETE FROM pending_jobs WHERE job_key=?").run(key);
				return lease;
			}
			return undefined;
		});
	}
	transition(
		id: string,
		expected: readonly string[],
		update: (lease: LeaseProgress) => void,
		type: string,
		at: string,
	): Lease | undefined {
		return this.transaction(() => {
			const lease = this.get(id);
			if (!lease || !expected.includes(lease.state)) return undefined;
			const before = clone(LeaseSchema, lease);
			const identity = leaseFinancialIdentity(lease);
			update(lease);
			if (before.pipelineId && before.result) {
				if (!lease.result)
					throw new Error("native pipeline result is immutable");
				lease.result = nativeCommandResult(before, lease.result);
			}

			if (lease.state === "dispatching" && !lease.dispatchingAt)
				lease.dispatchingAt = at;
			if (leaseFinancialIdentity(lease) !== identity)
				throw new Error("lease financial identity is immutable");
			const retirement = validateIsolatedRetirementTransition(
				this.options.providers,
				before,
				lease,
				type,
				at,
			);
			if (
				!retirement &&
				["dispatching", "claiming", "running"].includes(lease.state)
			) {
				const queueDurationMs = lease.pipelineId
					? this.pipelineQueueDurationMs(lease, at)
					: this.queueHistory(
							create(JobSchema, {
								id: lease.jobId,
								repositoryId: lease.repositoryId,
								runAttempt: lease.runAttempt,
							}),
							at,
						).durationMs;
				this.authorizeHeldEffect(lease, at, queueDurationMs);
				if (lease.budgetId) {
					if (!this.options.sharedBudget)
						throw new Error("shared CI budget authority unavailable");
					this.options.sharedBudget.claim(
						lease,
						ciLeasePolicyMeasurements(lease, this.all(), queueDurationMs),
					);
				}
			} else if (!retirement && lease.state === "uncertain" && lease.budgetId)
				this.options.sharedBudget?.uncertain(lease);
			this.append(lease, type, at);
			return lease;
		});
	}
	repinRun(id: string, fromRunId: number, toRunId: number, at: string): Lease {
		return this.transaction(() => {
			const lease = repinnedLease(this.get(id), fromRunId, toRunId);
			this.append(lease, "ci.RunRepinned", at);
			return lease;
		});
	}
	private authorizeHeldEffect(
		lease: Lease,
		at: string,
		queueDurationMs: number,
	): void {
		if (!ciQueueDeadlineOpen(lease.queueDeadlineAt, at))
			throw new Error(
				"durable policy revoked lease execution: queue deadline expired",
			);
		const config = this.configuration()?.configuration;
		if (!config) {
			if (lease.budgetId)
				throw new Error(
					"durable policy revoked lease execution: shared lease requires a stored configuration",
				);
			return;
		}
		const account = config.accounts.find(
			(entry) => entry.id === lease.accountId,
		);
		if (!account)
			throw new Error(
				"durable policy revoked lease execution: account is missing",
			);
		if (
			!lease.pipelineId &&
			!config.connections.some(
				(entry) =>
					entry.accountId === lease.accountId &&
					entry.repositoryId === lease.repositoryId &&
					entry.installationId === lease.installationId &&
					entry.repository.toLowerCase() === lease.repository.toLowerCase(),
			)
		)
			throw new Error(
				"durable policy revoked lease execution: repository binding changed",
			);
		const desired = this.controlRecord(`ci-policy:${account.id}`);
		const effective = desired
			? effectiveCiAccount(
					account,
					parseCiPolicy(desired.bodyJson, this.options.providers),
				)
			: account;
		const identity = ciBudgetIdentity(effective, at);
		if (
			identity.budgetTenantId !== lease.budgetTenantId ||
			identity.budgetId !== lease.budgetId ||
			identity.budgetPeriodId !== lease.budgetPeriodId ||
			identity.budgetPolicyRevision !== lease.budgetPolicyRevision ||
			identity.budgetPolicyDigest !== lease.budgetPolicyDigest ||
			lease.reservedMinutes >
				effective.maxRuntimeMinutes + effective.startupMinutes ||
			lease.reservedMinutes < effective.startupMinutes
		)
			throw new Error(
				"durable policy revoked lease execution: budget scope or runtime changed",
			);
		const selected = route(
			{
				...effective,
				maxRuntimeMinutes: lease.reservedMinutes - effective.startupMinutes,
				offers: effective.offers.map((offer) => ({
					...offer,
					enabled:
						offer.enabled &&
						offer.id === lease.offerId &&
						offer.provider === lease.provider &&
						offer.providerAccountId === lease.providerAccountId &&
						offer.runsOn === lease.runsOn,
				})),
			},
			this.all().filter((entry) => entry.id !== lease.id),
			at,
			{
				providers: this.options.providers,
				phase: this.options.sharedBudget ? "plan" : "admit",
				attempt: leaseRunAttempt(lease),
				queueDurationMs,
			},
		);
		if (
			!selected ||
			selected.paidMicros > lease.reservedPaidMicros ||
			selected.freeMinutes < lease.reservedFreeMinutes ||
			selected.offer.priceMicrosPerMinute !== lease.priceMicrosPerMinute ||
			compareCiUsageInstants(
				selected.offer.validUntil,
				lease.freeValidUntil,
			) !== 0
		)
			throw new Error(
				"durable policy revoked lease execution: held offer funding changed",
			);
	}
	queue(job: Job, at: string): void {
		this.transaction(() => this.queueInside(job, at));
	}

	queueHistory(job: Job, at: string, account?: Account) {
		const prior = this.events()
			.filter((event) => event.type === "ci.JobQueued")
			.map((event) => ({
				job: fromJsonString(JobSchema, event.detail),
				at: event.at,
			}))
			.filter(
				(entry) =>
					entry.job.repositoryId === job.repositoryId &&
					entry.job.id === job.id &&
					entry.job.runAttempt === job.runAttempt,
			);
		const allLeases = this.all();
		const leases = allLeases.filter(
			(lease) =>
				lease.repositoryId === job.repositoryId &&
				lease.jobId === job.id &&
				lease.runAttempt === job.runAttempt,
		);
		const observedAt = Date.parse(at);
		const firstSeen = earliestCiReceipt(at, [
			...prior.map((entry) => entry.at),
			...leases.map((lease) => lease.createdAt),
		]);
		return {
			allLeases,
			leases,
			durationMs: observedAt - Date.parse(firstSeen),
			demand: pinCiQueueDeadline(job, firstSeen, account, [
				...prior.map((entry) => entry.job.queueDeadlineAt),
				...leases.map((lease) => lease.queueDeadlineAt),
			]),
		};
	}
	private pipelineQueueDurationMs(lease: Lease, at: string): number {
		const observedAt = Date.parse(at);
		const receipts = this.all()
			.filter(
				(entry) =>
					entry.accountId === lease.accountId &&
					entry.pipelineId === lease.pipelineId,
			)
			.map((entry) => entry.createdAt);
		return (
			observedAt -
			Date.parse(earliestCiReceipt(at, [lease.createdAt, ...receipts]))
		);
	}
	/** Expire only untouched demand. Once provider work may exist, keep its hold. */
	expireQueued(job: Job, at: string, expectedRevision?: number): boolean {
		return this.transaction(() => {
			if (
				expectedRevision !== undefined &&
				this.configuration()?.revision !== expectedRevision
			)
				throw new Error("configuration revision conflict");
			const key = `${job.repositoryId}:${job.id}:${job.runAttempt}`;
			const row = this.db
				.prepare("SELECT body FROM pending_jobs WHERE job_key=?")
				.get(key);
			const pending = row
				? fromJsonString(JobSchema, z.string().parse(row.body))
				: job;
			if (!ciUsageAtOrBefore(pending.queueDeadlineAt, at)) return false;
			const leases = this.all().filter(
				(lease) =>
					lease.repositoryId === job.repositoryId &&
					lease.jobId === job.id &&
					lease.runAttempt === job.runAttempt &&
					(lease.actualJobId === 0 || lease.actualJobId === job.id) &&
					ACTIVE_STATES.has(lease.state),
			);
			if (
				this.assignedJob(pending) ||
				leases.some((lease) => !isUnassignedCiReservation(lease))
			)
				return false;
			for (const lease of leases) {
				lease.state = "cancelled";
				this.append(lease, "ci.LeaseExpired", at);
			}
			if (
				this.db.prepare("SELECT 1 FROM terminal_jobs WHERE job_key=?").get(key)
			)
				return true;
			this.db.prepare("DELETE FROM pending_jobs WHERE job_key=?").run(key);
			this.db
				.prepare("INSERT OR IGNORE INTO terminal_jobs(job_key) VALUES(?)")
				.run(key);
			this.db.prepare("INSERT INTO events(body) VALUES(?)").run(
				toJsonString(
					CiEventSchema,
					create(CiEventSchema, {
						type: "ci.JobExpired",
						at,
						accountId: this.jobOwner(pending),
						detail: toJsonString(JobSchema, pending),
					}),
				),
			);
			return true;
		});
	}
	private queueInside(job: Job, at: string): void {
		const key = `${job.repositoryId}:${job.id}:${job.runAttempt}`;
		if (
			this.db.prepare("SELECT 1 FROM terminal_jobs WHERE job_key=?").get(key) ||
			this.db.prepare("SELECT 1 FROM assigned_jobs WHERE job_key=?").get(key) ||
			this.db.prepare("SELECT 1 FROM pending_jobs WHERE job_key=?").get(key) ||
			this.all().some(
				(lease) =>
					lease.repositoryId === job.repositoryId &&
					lease.jobId === job.id &&
					lease.runAttempt === job.runAttempt &&
					ACTIVE_STATES.has(lease.state) &&
					(lease.actualJobId === 0 || lease.actualJobId === job.id),
			)
		)
			return;
		const config = this.configuration()?.configuration;
		const binding = config?.connections.find(
			(entry) =>
				entry.repositoryId === job.repositoryId &&
				entry.installationId === job.installationId &&
				entry.repository.toLowerCase() === job.repository.toLowerCase(),
		);
		const account = config?.accounts.find(
			(entry) => entry.id === binding?.accountId,
		);
		const desired = account && this.controlRecord(`ci-policy:${account.id}`);
		const effective =
			account &&
			(desired
				? effectiveCiAccount(
						account,
						parseCiPolicy(desired.bodyJson, this.options.providers),
					)
				: account);
		const { demand: pinned } = this.queueHistory(job, at, effective);
		if (!ciQueueDeadlineOpen(pinned.queueDeadlineAt, at)) {
			this.expireQueued(pinned, at);
			return;
		}
		const detail = toJsonString(JobSchema, pinned);
		this.db.prepare("INSERT INTO events(body) VALUES (?)").run(
			toJsonString(
				CiEventSchema,
				create(CiEventSchema, {
					type: "ci.JobQueued",
					at,
					accountId: this.jobOwner(pinned),
					detail,
				}),
			),
		);
		this.db
			.prepare("INSERT INTO pending_jobs(job_key,body) VALUES (?,?)")
			.run(key, detail);
	}
	pendingJobs(): Job[] {
		return this.db
			.prepare("SELECT body FROM pending_jobs ORDER BY rowid")
			.all()
			.map((row) => fromJsonString(JobSchema, z.string().parse(row.body)));
	}
	assignedJob(job: Job): { leaseId: string; version: string } | undefined {
		const row = this.db
			.prepare("SELECT lease_id,version FROM assigned_jobs WHERE job_key=?")
			.get(`${job.repositoryId}:${job.id}:${job.runAttempt}`);
		return row
			? {
					leaseId: z.string().parse(row.lease_id),
					version: z.string().parse(row.version),
				}
			: undefined;
	}
	clearAssignedJob(
		job: Job,
		leaseId: string,
		version: string,
		at: string,
	): boolean {
		return this.transaction(() => {
			const lease = this.get(leaseId);
			if (!lease || ACTIVE_STATES.has(lease.state)) return false;
			const key = `${job.repositoryId}:${job.id}:${job.runAttempt}`;
			const changed =
				this.db
					.prepare(
						"DELETE FROM assigned_jobs WHERE job_key=? AND lease_id=? AND version=?",
					)
					.run(key, leaseId, version).changes === 1;
			if (changed)
				this.db.prepare("INSERT INTO events(body) VALUES (?)").run(
					toJsonString(
						CiEventSchema,
						create(CiEventSchema, {
							type: "ci.JobAssignmentCleared",
							at,
							accountId: lease.accountId,
							leaseId,
							detail: toJsonString(JobSchema, job),
						}),
					),
				);
			return changed;
		});
	}

	observe(job: Job, at: string): void {
		this.transaction(() => {
			if (job.action === "completed") {
				const key = `${job.repositoryId}:${job.id}:${job.runAttempt}`;
				this.db
					.prepare("INSERT OR IGNORE INTO terminal_jobs(job_key) VALUES (?)")
					.run(key);
				this.db.prepare("DELETE FROM pending_jobs WHERE job_key=?").run(key);
				this.db.prepare("DELETE FROM assigned_jobs WHERE job_key=?").run(key);
				this.db.prepare("INSERT INTO events(body) VALUES (?)").run(
					toJsonString(
						CiEventSchema,
						create(CiEventSchema, {
							type: "ci.JobCompleted",
							at,
							accountId: this.jobOwner(job),
							detail: toJsonString(JobSchema, job),
						}),
					),
				);
			}
			if (job.runnerName) {
				const lease = this.all().find(
					(candidate) =>
						candidate.repositoryId === job.repositoryId &&
						candidate.installationId === job.installationId &&
						candidate.repository.toLowerCase() ===
							job.repository.toLowerCase() &&
						candidate.runnerName === job.runnerName,
				);
				const settledSandbox =
					lease?.state === "completed" &&
					this.options.providers.get(lease.provider)?.settlement === "native" &&
					lease.sandboxStage === "stopped" &&
					lease.runnerDeletionConfirmed &&
					!!lease.settledAt;
				if (lease && (ACTIVE_STATES.has(lease.state) || settledSandbox)) {
					if (lease.actualJobId && lease.actualJobId !== job.id)
						throw new Error("runner job assignment conflict");
					lease.actualJobId = job.id;
					this.append(
						lease,
						settledSandbox ? "ci.LateJobObserved" : "ci.JobObserved",
						at,
					);
					if (settledSandbox && job.action !== "completed") return;
					if (
						job.action === "in_progress" &&
						this.db
							.prepare("SELECT 1 FROM terminal_jobs WHERE job_key=?")
							.get(`${job.repositoryId}:${job.id}:${job.runAttempt}`)
					)
						return;
					if (job.action === "in_progress" || job.action === "completed") {
						if (job.action === "in_progress") {
							const key = `${job.repositoryId}:${job.id}:${job.runAttempt}`;
							const prior = this.db
								.prepare("SELECT lease_id FROM assigned_jobs WHERE job_key=?")
								.get(key);
							if (prior && prior.lease_id !== lease.id)
								throw new Error("job assigned to another runner");
							const version = randomUUID();
							this.db
								.prepare(
									"INSERT INTO assigned_jobs(job_key,lease_id,version) VALUES(?,?,?) ON CONFLICT(job_key) DO UPDATE SET version=excluded.version",
								)
								.run(key, lease.id, version);
							this.db.prepare("INSERT INTO events(body) VALUES (?)").run(
								toJsonString(
									CiEventSchema,
									create(CiEventSchema, {
										type: "ci.JobAssigned",
										at,
										accountId: lease.accountId,
										leaseId: lease.id,
										detail: JSON.stringify({
											job: JSON.parse(toJsonString(JobSchema, job)),
											version,
										}),
									}),
								),
							);
						}
						for (const duplicate of this.all()) {
							if (
								duplicate.id !== lease.id &&
								duplicate.accountId === lease.accountId &&
								duplicate.repositoryId === job.repositoryId &&
								duplicate.jobId === job.id &&
								duplicate.runAttempt === job.runAttempt &&
								isUnassignedCiReservation(duplicate)
							) {
								duplicate.state = "cancelled";
								this.append(duplicate, "ci.LeaseCancelled", at);
							}
						}
						this.db
							.prepare("DELETE FROM pending_jobs WHERE job_key=?")
							.run(`${job.repositoryId}:${job.id}:${job.runAttempt}`);
					}
				}
			}
			// Original-job completion NEVER releases a host reservation.
		});
	}
	settle(
		id: string,
		hostRunId: number,
		billedMinutes: number,
		at: string,
		unmet?: Job,
		completedAt = at,
		result?: PipelineResult,
		evidence?: BudgetSettlementEvidence,
	): Lease | undefined {
		return this.transaction(() => {
			const lease = this.get(id);
			if (!lease || !ACTIVE_STATES.has(lease.state)) return undefined;
			if (lease.hostRunId !== 0 && lease.hostRunId !== hostRunId)
				throw new Error("host run mismatch");
			if (
				!validFinancialTime(at) ||
				!validFinancialTime(completedAt) ||
				!validFinancialTime(lease.createdAt) ||
				compareFinancialTime(completedAt, lease.createdAt) < 0 ||
				compareFinancialTime(completedAt, at) > 0
			)
				throw new Error("invalid settlement completion time");
			if (
				!Number.isFinite(billedMinutes) ||
				billedMinutes < 0 ||
				billedMinutes > Number.MAX_SAFE_INTEGER
			)
				throw new Error("invalid settlement");
			lease.hostRunId = hostRunId;
			lease.state = "completed";
			lease.billedMinutes = billedMinutes;
			const quote = allocationQuote(
				ciUsageAtOrBefore(completedAt, lease.freeValidUntil)
					? lease.reservedFreeMinutes
					: 0,
				[],
				billedMinutes,
				lease.priceMicrosPerMinute,
			);
			if (!Number.isSafeInteger(quote.paid))
				throw new Error("unsafe settlement cost");
			lease.billedFreeMinutes = quote.reservedFree;
			lease.paidMicros = quote.paid;
			lease.settledAt = at;
			lease.usageCompletedAt = completedAt;
			lease.usageProvenance = evidence ? "provider-final" : "estimated";
			lease.usageEvidenceRef = evidence?.usageEvidenceRef ?? "";
			if (result)
				lease.result = lease.pipelineId
					? nativeCommandResult(lease, result)
					: result;
			if (lease.budgetId) {
				if (!this.options.sharedBudget)
					throw new Error("shared CI budget authority unavailable");
				if (evidence)
					assertCiParentSettlement(
						lease,
						this.options.sharedBudget.settle(lease, evidence),
						evidence,
					);
				else {
					lease.state = "uncertain";
					this.options.sharedBudget.uncertain(lease);
				}
			}
			this.append(
				lease,
				lease.state === "completed" ? "ci.HostSettled" : "ci.UsageEstimated",
				at,
			);
			if (lease.paidMicros > lease.reservedPaidMicros)
				this.append(lease, "ci.BudgetOverrun", at);
			if (unmet) this.queueInside(unmet, at);
			return lease;
		});
	}
	recordPipelineOperation(
		id: string,
		externalOperationId: string,
		at: string,
	): void {
		if (!/^[!-~]{1,500}$/u.test(externalOperationId))
			throw new Error("invalid native pipeline execution identity");
		this.transaction(() => {
			const lease = this.get(id);
			if (!lease?.pipelineId)
				throw new Error("pipeline is not awaiting native execution identity");
			if (lease.externalOperationId === externalOperationId) return;
			if (lease.externalOperationId)
				throw new Error("native pipeline execution identity is immutable");
			if (!["running", "uncertain"].includes(lease.state))
				throw new Error("pipeline is not awaiting native execution identity");
			lease.externalOperationId = externalOperationId;
			this.append(lease, "ci.NativeExecutionBound", at);
		});
	}
	recordPipelineResult(id: string, result: PipelineResult, at: string): void {
		this.transaction(() => {
			const lease = this.get(id);
			if (!lease)
				throw new Error(
					"pipeline result does not match active durable execution",
				);
			const next = nativeCommandResult(lease, result);
			if (next === lease.result) return;
			if (!["running", "uncertain"].includes(lease.state))
				throw new Error(
					"pipeline result does not match active durable execution",
				);
			lease.result = next;
			this.append(lease, "ci.PipelineResultObserved", at);
		});
	}
	/** Positive provider final usage, bound to the durable execution identity. */
	settlePipelineUsage(
		id: string,
		observation: PipelineUsageObservation,
		at: string,
		result?: PipelineResult,
	): Lease | undefined {
		return this.transaction(() => {
			const lease = this.get(id);
			if (
				!lease?.pipelineId ||
				(!ACTIVE_STATES.has(lease.state) &&
					!(
						lease.state === "completed" && lease.usageProvenance === "estimated"
					))
			)
				return undefined;
			if (result) lease.result = nativeCommandResult(lease, result);
			if (
				!lease.externalOperationId ||
				observation.leaseId !== lease.id ||
				observation.pipelineId !== lease.pipelineId ||
				observation.pipelineDigest !== lease.pipelineDigest ||
				observation.provider !== lease.provider ||
				observation.providerAccountId !== lease.providerAccountId ||
				observation.externalOperationId !== lease.externalOperationId ||
				!observation.usageFinal ||
				!observation.stopped ||
				!observation.usageEvidenceRef?.trim() ||
				!observation.sourceStoppedEvidenceRef?.trim() ||
				!validCiUsageWindow(lease.createdAt, observation.completedAt, at) ||
				![
					observation.billedMinutes,
					observation.billedFreeMinutes,
					observation.paidMicros,
				].every((value) => Number.isSafeInteger(value) && value >= 0) ||
				observation.billedFreeMinutes > observation.billedMinutes ||
				observation.billedFreeMinutes > lease.reservedFreeMinutes
			)
				throw new Error(
					"native pipeline usage proof does not match the durable execution",
				);
			lease.state = "completed";
			lease.billedMinutes = observation.billedMinutes;
			lease.billedFreeMinutes = observation.billedFreeMinutes;
			lease.paidMicros = observation.paidMicros;
			lease.settledAt = at;
			lease.usageCompletedAt = observation.completedAt;
			lease.usageProvenance = "provider-final";
			lease.usageEvidenceRef = observation.usageEvidenceRef;

			if (lease.budgetId) {
				if (!this.options.sharedBudget)
					throw new Error("shared CI budget authority unavailable");
				assertCiParentSettlement(
					lease,
					this.options.sharedBudget.settle(lease, observation),
					observation,
				);
			}
			this.append(lease, "ci.HostSettled", at);
			if (lease.paidMicros > lease.reservedPaidMicros)
				this.append(lease, "ci.BudgetOverrun", at);
			return lease;
		});
	}
	/** Reconcile delayed native financial finality without creating any execution resource. */
	reconcileSharedBudget(
		id: string,
		paidMicros: number,
		evidence: BudgetSettlementEvidence,
		at: string,
	): Lease {
		return this.transaction(() => {
			const lease = this.get(id);
			if (
				!lease?.budgetId ||
				!this.options.sharedBudget ||
				!["reserved", "cancelled", "uncertain", "completed"].includes(
					lease.state,
				) ||
				!Number.isSafeInteger(paidMicros) ||
				paidMicros < 0
			)
				throw new Error(
					"shared CI usage is not awaiting financial reconciliation",
				);
			if (
				!validCiUsageWindow(
					lease.createdAt,
					lease.usageCompletedAt || lease.createdAt,
					at,
				) ||
				(lease.settledAt && !ciUsageAtOrBefore(lease.settledAt, at))
			)
				throw new Error("invalid CI reconciliation time");
			const finalized =
				lease.state === "completed" &&
				lease.usageProvenance === "provider-final";
			if (finalized) {
				if (
					lease.paidMicros !== paidMicros ||
					lease.usageEvidenceRef !== evidence.usageEvidenceRef
				)
					throw new Error("final CI financial usage is immutable");
			} else {
				lease.paidMicros = paidMicros;
				lease.usageProvenance = "provider-final";
				lease.usageEvidenceRef = evidence.usageEvidenceRef;
				lease.state = "completed";
				lease.settledAt = at;
			}

			assertCiParentSettlement(
				lease,
				this.options.sharedBudget.settle(lease, evidence),
				evidence,
			);
			if (finalized) return lease;
			this.append(lease, "ci.HostSettled", at);
			if (paidMicros > lease.reservedPaidMicros)
				this.append(lease, "ci.BudgetOverrun", at);
			return lease;
		});
	}
	releaseUnusedSharedBudget(
		id: string,
		evidenceRef: string,
		at = new Date().toISOString(),
	): void {
		this.transaction(() => {
			const lease = this.get(id);
			if (
				!lease?.budgetId ||
				!this.options.sharedBudget ||
				lease.state !== "cancelled"
			)
				throw new Error("unused shared CI hold is not durably cancelled");
			const receipt = this.options.sharedBudget.releaseUnused(
				lease,
				evidenceRef,
			);
			const releaseRef = ciParentReleaseEvidenceRef(
				lease,
				receipt,
				evidenceRef,
			);
			if (lease.budgetReleaseEvidenceRef === releaseRef) return;
			if (lease.budgetReleaseEvidenceRef)
				throw new Error("parent release receipt replay differs");
			lease.budgetReleaseEvidenceRef = releaseRef;
			this.append(lease, "ci.ParentBudgetReleased", at);
		});
	}
	cancelAndRequeue(id: string, job: Job, at: string): void {
		this.transaction(() => {
			const lease = this.get(id);
			if (
				!lease ||
				!isUnassignedCiReservation(lease) ||
				!isOriginalCiWorkflowDemand(lease, job)
			)
				return;
			lease.state = "cancelled";
			this.append(lease, "ci.LeaseCancelled", at);
			this.queueInside(job, at);
		});
	}
	withdrawQueuedJob(
		job: Job,
		at: string,
		expectedRevision?: number,
		exceptLeaseId?: string,
	): boolean {
		return this.transaction(() => {
			if (
				expectedRevision !== undefined &&
				this.configuration()?.revision !== expectedRevision
			)
				throw new Error("configuration revision conflict");

			const key = `${job.repositoryId}:${job.id}:${job.runAttempt}`;
			let changed = false;
			const configuration = this.configuration()?.configuration;
			for (const lease of this.all()) {
				if (
					lease.repositoryId !== job.repositoryId ||
					lease.jobId !== job.id ||
					lease.runAttempt !== job.runAttempt ||
					(lease.actualJobId !== 0 && lease.actualJobId !== job.id) ||
					!ACTIVE_STATES.has(lease.state)
				)
					continue;
				if (exceptLeaseId && lease.id === exceptLeaseId) continue;
				const offer = configuration?.accounts
					.find((account) => account.id === lease.accountId)
					?.offers.find((candidate) => candidate.id === lease.offerId);
				if (!this.options.providers.get(lease.provider)?.abortIsolated(offer))
					continue;
				lease.state = "cancelled";
				this.append(lease, "ci.LeaseCancelled", at);
				changed = true;
			}
			if (
				this.db.prepare("DELETE FROM pending_jobs WHERE job_key=?").run(key)
					.changes
			) {
				this.db.prepare("INSERT INTO events(body) VALUES(?)").run(
					toJsonString(
						CiEventSchema,
						create(CiEventSchema, {
							type: "ci.JobWithdrawn",
							at,
							accountId: this.jobOwner(job),
							detail: toJsonString(JobSchema, job),
						}),
					),
				);
				changed = true;
			}
			return changed;
		});
	}
	abortIsolatedAndRequeue(id: string, job: Job, at: string): void {
		this.transaction(() => {
			const lease = this.get(id);
			if (!lease) return;
			const configuration = this.configuration()?.configuration;
			const offer = configuration?.accounts
				.find((account) => account.id === lease.accountId)
				?.offers.find((candidate) => candidate.id === lease.offerId);
			if (
				!ACTIVE_STATES.has(lease.state) ||
				!this.options.providers.get(lease.provider)?.abortIsolated(offer) ||
				!isOriginalCiWorkflowDemand(lease, job)
			)
				return;
			lease.state = "cancelled";
			this.append(lease, "ci.LeaseCancelled", at);
			this.queueInside(job, at);
		});
	}
	recover(at: string): void {
		for (const lease of this.all()) {
			if (lease.pipelineId && lease.state === "reserved") {
				// No backend call can precede PipelineStarted. Release untouched
				// reservations so a restarted coordinator can re-admit current policy.
				this.transition(
					lease.id,
					["reserved"],
					(entry) => {
						entry.state = "cancelled";
					},
					"ci.LeaseCancelled",
					at,
				);
				continue;
			}
			this.transition(
				lease.id,
				lease.pipelineId
					? ["dispatching", "claiming", "running"]
					: ["dispatching", "claiming"],
				(entry) => {
					entry.state = "uncertain";
				},
				"ci.LeaseUncertain",
				at,
			);
		}
	}
	/** Rebuild query state from the append-only event log; terminal tombstones are separate intake state. */
	rebuild(): void {
		this.transaction(() => {
			this.db.exec(
				"DELETE FROM leases; DELETE FROM pending_jobs; DELETE FROM terminal_jobs; DELETE FROM assigned_jobs; DELETE FROM configuration_state; DELETE FROM control_records;",
			);
			for (const event of this.events()) {
				if (event.type === "ci.RateReattested") continue;
				if (event.type === "ci.ConfigurationChanged") {
					readConfigurationState(event.detail);
					this.db
						.prepare(
							"INSERT INTO configuration_state(id,body) VALUES (1,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body",
						)
						.run(event.detail);
					continue;
				}
				if (event.type === "ci.ControlRecordUpdated") {
					const record = fromJsonString(ControlRecordSchema, event.detail);
					if (record.key.startsWith("ci-policy:")) {
						if (record.accountId !== event.accountId)
							throw new Error(
								"control record event belongs to another account",
							);
						validatePolicyControlRecord(
							this.options.providers,
							record.key,
							record.accountId,
							record.bodyJson,
						);
					}
					this.db
						.prepare(
							"INSERT INTO control_records(key,body) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET body=excluded.body",
						)
						.run(record.key, event.detail);
					continue;
				}
				if (
					["ci.JobAssigned", "ci.JobAssignmentCleared"].includes(event.type)
				) {
					if (event.type === "ci.JobAssigned") {
						const { job: body, version } = z
							.object({ job: z.json(), version: z.string().min(1) })
							.parse(JSON.parse(event.detail));
						const job = fromJsonString(JobSchema, JSON.stringify(body));
						const key = `${job.repositoryId}:${job.id}:${job.runAttempt}`;
						this.db
							.prepare(
								"INSERT INTO assigned_jobs(job_key,lease_id,version) VALUES (?,?,?) ON CONFLICT(job_key) DO UPDATE SET lease_id=excluded.lease_id,version=excluded.version",
							)
							.run(key, event.leaseId, version);
						this.db
							.prepare("DELETE FROM pending_jobs WHERE job_key=?")
							.run(key);
					} else {
						const job = fromJsonString(JobSchema, event.detail);
						this.db
							.prepare(
								"DELETE FROM assigned_jobs WHERE job_key=? AND lease_id=?",
							)
							.run(
								`${job.repositoryId}:${job.id}:${job.runAttempt}`,
								event.leaseId,
							);
					}
					continue;
				}

				if (event.type === "ci.JobWithdrawn") {
					const job = fromJsonString(JobSchema, event.detail);
					this.db
						.prepare("DELETE FROM pending_jobs WHERE job_key=?")
						.run(`${job.repositoryId}:${job.id}:${job.runAttempt}`);
					continue;
				}
				if (
					["ci.JobQueued", "ci.JobCompleted", "ci.JobExpired"].includes(
						event.type,
					)
				) {
					const job = fromJsonString(JobSchema, event.detail);
					const key = `${job.repositoryId}:${job.id}:${job.runAttempt}`;
					if (event.type !== "ci.JobQueued") {
						this.db
							.prepare("DELETE FROM assigned_jobs WHERE job_key=?")
							.run(key);
						this.db
							.prepare(
								"INSERT OR IGNORE INTO terminal_jobs(job_key) VALUES (?)",
							)
							.run(key);
						this.db
							.prepare("DELETE FROM pending_jobs WHERE job_key=?")
							.run(key);
					} else {
						this.db
							.prepare(
								"INSERT OR IGNORE INTO pending_jobs(job_key,body) VALUES (?,?)",
							)
							.run(key, event.detail);
					}
					continue;
				}
				const lease = fromJsonString(LeaseSchema, event.detail);
				if (event.type === "ci.LeaseReserved")
					this.db
						.prepare("DELETE FROM pending_jobs WHERE job_key=?")
						.run(this.leaseKey(lease));
				this.db
					.prepare(
						"INSERT INTO leases(id,job_key,body) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body",
					)
					.run(lease.id, this.leaseKey(lease), event.detail);
			}
		});
	}
}
