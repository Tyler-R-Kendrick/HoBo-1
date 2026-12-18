import { createHash } from "node:crypto";
import { isJsonNumber, isJsonObject, isJsonString } from "@hobo/core/json";
import {
	addAvailable,
	addUpper,
	availableCredits,
	costForUnits,
	exposureWithinBudget,
	moneySumExceeds,
	remainingMoney,
	subtractAvailable,
	subtractUpper,
} from "./money.js";
import { compareCodeUnits } from "./order.js";

export const DISPATCHER_SCHEMA_VERSION = "hobo.dispatcher/credit";

export const DISPATCH_EVENTS = Object.freeze({
	DispatchDecided: "dispatch.Decided",
	MatchDecided: "match.Decided",
	ReservationReserved: "dispatch.ReservationReserved",
	ReservationStarted: "dispatch.ReservationStarted",
	ReservationConfirmed: "dispatch.ReservationConfirmed",
	ReservationReleased: "dispatch.ReservationReleased",
	ReservationExpired: "dispatch.ReservationExpired",
	LedgerTimeAdvanced: "dispatch.LedgerTimeAdvanced",
} as const);

export type DispatchCategory = "runner" | "build-machine" | "traffic-backend";
export type DispatchObjective = "min-cost" | "maximize-credits";
export type CreditFacts = "present" | "present-empty" | "missing" | "invalid";

const DEFAULT_OBJECTIVE: DispatchObjective = "min-cost";
const OBJECTIVES = new Set<DispatchObjective>(["min-cost", "maximize-credits"]);
const DISPATCH_CATEGORIES = new Set<DispatchCategory>([
	"runner",
	"build-machine",
	"traffic-backend",
]);
const CATEGORY_DIMENSIONS: Readonly<Record<DispatchCategory, string>> =
	Object.freeze({
		runner: "runner.minutes",
		"build-machine": "build.minutes",
		"traffic-backend": "traffic.requests",
	});
const LARGE_SCORE = Number.MAX_SAFE_INTEGER;
const SHA256_REF = /^sha256:[a-f0-9]{64}$/;

export interface CreditGrant {
	creditId: string;
	freeHeadroom: number;
	expiresAt?: string;
	windowEnd?: string;
}

export interface CreditAccount {
	providerId: string;
	dimension: string;
	currency?: string;
	listUnitCost?: number;
	freeHeadroom?: number;
	rateHeadroom?: number;
	concurrencyHeadroom?: number;
	budgetCap?: number;
	spendToDate?: number;
	reservedUnits?: number;
	reservedCost?: number;
	credits?: CreditGrant[];
}

export type LedgerSequence = number | string;

export interface CreditLedgerView {
	view: "CreditLedgerView";
	seq: LedgerSequence;
	digest?: string;
	balanceHash?: string;
	asOf?: string;
	accounts: CreditAccount[];
	reservations?: DispatchReservation[];
}

export interface DispatchReservation {
	reservationId: string;
	providerId: string;
	dimension: string;
	units: number;
	expectedSeq: LedgerSequence;
	committedSeq: LedgerSequence;
	status: "pending" | "running" | "confirmed" | "released" | "expired";
	expiresAt?: string | null;
	confirmedSeq?: LedgerSequence;
	releasedSeq?: LedgerSequence;
	releaseReason?: string;
	providerUsageSeq?: number;
	startedSeq?: LedgerSequence;
	consumption?: ReservedConsumption;
	reservedCost?: number;
	actualCost?: number;
	commandHash?: string;
	unitCost?: number;
	switchingCost?: number;
	dispatchRequestHash?: string;
	decisionInputJson?: string;
	estimatedCost?: number;
	usageEvidenceRef?: string;
}

interface ReservedConsumption {
	freeHeadroom: number;
	credits: { creditId: string; units: number }[];
	rateUnits?: number;
	concurrencySlots?: number;
}

export interface DispatchProviderInput {
	id?: string;
	providerId?: string;
	category: DispatchCategory;
	registered?: boolean;
	dimension?: string;
	listUnitCost?: number;
	switchingCost?: number;
}

export interface HysteresisInput {
	incumbentProviderId: string;
	minimumSavings: number;
	dwellWindow: string;
	observedAt: string;
	savingsSince?: string;
	challengerProviderId?: string;
}

export interface DispatchFact<T = unknown> {
	type: string;
	data: T;
}

export interface DispatchDecidedData {
	dispatchId: string;
	category: DispatchCategory;
	selectedProvider: string;
	objective: DispatchObjective;
	ledgerInput: {
		view: "CreditLedgerView";
		seq: LedgerSequence;
		reservationId: string;
		balanceHash: string;
	};
	candidates: {
		provider: string;
		effectiveMarginalCost: number;
		rationale: string;
	}[];
}

export function createDispatcherRegistry(
	providers: DispatchProviderInput[] = [],
) {
	if (!Array.isArray(providers)) {
		throw new TypeError("providers must be an array");
	}

	const records = providers.map(parseDispatchProvider);
	const byCategory = new Map<string, typeof records>();
	const providerKeys = new Set<string>();
	for (const record of records) {
		const key = canonicalJson([record.category, record.providerId]);
		if (providerKeys.has(key))
			throw new TypeError("duplicate dispatcher provider in category");
		providerKeys.add(key);
		if (!record.registered) continue;
		const bucket = byCategory.get(record.category) ?? [];
		bucket.push(record);
		byCategory.set(record.category, bucket);
	}

	return {
		schema: `${DISPATCHER_SCHEMA_VERSION}.registry`,
		records,
		byCategory,
	};
}

export type DispatcherRegistry = ReturnType<typeof createDispatcherRegistry>;

export function decideDispatch(request) {
	const compareStrings = compareCodeUnits;
	assertObject(request, "request");
	const category = requireCategory(request.category);
	const objective = requireObjective(request.objective ?? DEFAULT_OBJECTIVE);
	const dispatchId = requireString(request.dispatchId, "request.dispatchId");
	const units = requirePositiveNumber(request.units ?? 1, "request.units");
	const registry = parseRegistry(request.registry);
	const candidates = registry.byCategory.get(category) ?? [];
	const ledgerView = parseCreditLedgerView(request.ledgerView);
	const estimatedCost = nonNegativeNumber(
		request.estimatedCost,
		"request.estimatedCost",
		0,
	);
	const hysteresisInput = parseHysteresis(request.hysteresis);
	const incumbentProviderId =
		request.incumbentProviderId ?? hysteresisInput?.incumbentProviderId;
	const reservationId = requireString(
		request.reservationId ?? `reservation-intent-${dispatchId}`,
		"request.reservationId",
	);

	if (candidates.length === 0) {
		return failedDecision({
			objective,
			reason: `no registered ${category} candidates`,
		});
	}

	const ranked = rankCreditCandidates({
		objective,
		candidates,
		ledgerView,
		units,
		compareStrings,
		minimumReservationCost: estimatedCost,
		incumbentProviderId,
	});
	const eligible = ranked.filter((candidate) => candidate.eligible);
	if (eligible.length === 0) {
		return {
			...failedDecision({
				objective,
				reason: "no eligible candidates within budget and capacity",
			}),
			ranking: publicDispatchRanking(ranked),
		};
	}
	const hysteresis = applyHysteresis(eligible, hysteresisInput);
	const finalRanked = [
		...hysteresis.ranked,
		...ranked.filter((candidate) => !candidate.eligible),
	];
	const winner = finalRanked[0];
	const dispatchEvent: DispatchFact<DispatchDecidedData> = {
		type: DISPATCH_EVENTS.DispatchDecided,
		data: {
			dispatchId,
			category,
			selectedProvider: winner.providerId,
			objective,
			ledgerInput: {
				view: "CreditLedgerView",
				seq: ledgerView.seq,
				reservationId,
				balanceHash: ledgerBalanceHash(ledgerView),
			},
			candidates: finalRanked.map((candidate) => ({
				provider: candidate.providerId,
				effectiveMarginalCost: candidate.effectiveMarginalCost,
				rationale: candidate.rationale,
			})),
		},
	};

	return {
		ok: true as const,
		schema: DISPATCHER_SCHEMA_VERSION,
		objective,
		selectedProvider: winner.providerId,
		ranking: publicDispatchRanking(finalRanked),
		hysteresis: hysteresis.public,
		dispatchEvent,
		replayInput: {
			category,
			dispatchId,
			objective,
			units,
			estimatedCost:
				request.estimatedCost === undefined ? undefined : estimatedCost,
			incumbentProviderId,
			hysteresis: hysteresisInput,
			reservationId,
			ledgerView: replayLedgerView(ledgerView),
			candidates: registry.records.map((record) => clone(record.source)),
		},
	};
}
export function decideCandidateDispatch({ candidates, ...request }) {
	return decideDispatch({
		...request,
		registry: createDispatcherRegistry(candidates),
	});
}

function replayLedgerView(ledgerView: CreditLedgerView): CreditLedgerView {
	return {
		...clone({ ...ledgerView, reservations: [] }),
		balanceHash: ledgerBalanceHash(ledgerView),
	};
}

export function createReservationLedger(initialLedgerView) {
	let current = parseCreditLedgerView(initialLedgerView);
	const eventLog: DispatchFact[] = [];

	function releaseReservation({ reservationId, reason, eventType }) {
		const next = clone(current);
		const reservation = findReservation(next, reservationId);
		if (reservation?.status !== "pending") {
			return {
				ok: false as const,
				status: "not-releasable",
				reservationId,
				ledgerView: clone(current),
			};
		}

		const account = reservationAccount(next, reservation);
		if (account) {
			restoreReservedFreeHeadroom(account, reservation.consumption);
			account.reservedCost = subtractUpper(
				account.reservedCost ?? 0,
				reservation.reservedCost ?? 0,
			);
			if (account.rateHeadroom !== undefined)
				account.rateHeadroom = addAvailable(
					account.rateHeadroom,
					reservation.consumption?.rateUnits ?? 0,
				);
			if (account.concurrencyHeadroom !== undefined)
				account.concurrencyHeadroom +=
					reservation.consumption?.concurrencySlots ?? 0;
			account.reservedUnits = subtractUpper(
				account.reservedUnits ?? 0,
				reservation.units,
			);
		}
		const committedSeq = advanceLedgerSequence(next.seq);
		reservation.status =
			eventType === DISPATCH_EVENTS.ReservationExpired ? "expired" : "released";
		reservation.releaseReason = reason;
		reservation.releasedSeq = committedSeq;
		next.seq = committedSeq;
		current = next;
		eventLog.push(
			reservationFact(eventType, reservation, {
				ledgerSeq: current.seq,
				reason,
			}),
		);

		return {
			ok: true as const,
			status: reservation.status,
			reservationId,
			committedSeq,
			reservation: clone(reservation),
			ledgerView: clone(current),
		};
	}

	return {
		snapshot() {
			return clone(current);
		},
		events() {
			return clone(eventLog);
		},
		reserve(request) {
			assertObject(request, "request");
			const providerId = requireString(
				request.providerId,
				"request.providerId",
			);
			const dimension = requireString(request.dimension, "request.dimension");
			const reservationId = requireString(
				request.reservationId,
				"request.reservationId",
			);
			const units = requirePositiveNumber(request.units ?? 1, "request.units");
			const expectedSeq = requireLedgerSequence(
				request.expectedSeq,
				"request.expectedSeq",
			);
			const expiresAt = optionalInstant(request.expiresAt, "request.expiresAt");
			const accountAtRead = findLedgerAccount(current, providerId, dimension);
			if (
				accountAtRead?.budgetCap !== undefined &&
				accountAtRead.listUnitCost === undefined &&
				request.unitCost === undefined &&
				request.estimatedCost === undefined
			)
				return {
					ok: false as const,
					status: "ineligible",
					reason: "hard-budget-price-missing",
					reservationId,
					ledgerView: clone(current),
				};
			const unitCost = nonNegativeNumber(
				request.unitCost ?? accountAtRead?.listUnitCost,
				"request.unitCost",
				0,
			);
			const switchingCost = nonNegativeNumber(
				request.switchingCost,
				"request.switchingCost",
				0,
			);
			const estimatedCost = nonNegativeNumber(
				request.estimatedCost,
				"request.estimatedCost",
				0,
			);
			const commandHash = stableHash({
				providerId,
				dimension,
				units,
				unitCost,
				switchingCost,
				estimatedCost,
				expiresAt,
			});
			const existing = findReservation(current, reservationId);
			if (existing) {
				if (existing.commandHash !== commandHash)
					return {
						ok: false as const,
						status: "reservation-id-conflict",
						reservationId,
						ledgerView: clone(current),
					};
				if (existing.status !== "pending")
					return {
						ok: false as const,
						status: "reservation-terminal",
						reservationId,
						reservation: clone(existing),
						ledgerView: clone(current),
					};
				if (
					existing.expiresAt &&
					current.asOf &&
					Date.parse(existing.expiresAt) <= Date.parse(current.asOf)
				)
					return {
						ok: false as const,
						status: "reservation-expired",
						reservationId,
						ledgerView: clone(current),
					};
				return {
					ok: true as const,
					status: "reserved",
					replayed: true,
					reservationId,
					providerId,
					dimension,
					units,
					expectedSeq: existing.expectedSeq,
					committedSeq: existing.committedSeq,
					reservation: clone(existing),
					ledgerView: clone(current),
				};
			}
			if (
				expiresAt &&
				current.asOf &&
				Date.parse(expiresAt) <= Date.parse(current.asOf)
			)
				return {
					ok: false as const,
					status: "reservation-expired",
					reservationId,
					ledgerView: clone(current),
				};

			if (expectedSeq !== current.seq) {
				return {
					ok: false as const,
					status: "cas-conflict",
					reservationId,
					providerId,
					dimension,
					expectedSeq,
					actualSeq: current.seq,
					ledgerView: clone(current),
				};
			}

			const next = clone(current);
			const account = findLedgerAccount(next, providerId, dimension);
			if (!account)
				return {
					ok: false as const,
					status: "ineligible",
					reason: "missing-provider-account",
					reservationId,
					providerId,
					dimension,
					ledgerView: clone(current),
				};
			const priced = rankCreditCandidate({
				candidate: {
					providerId,
					dimension,
					listUnitCost: unitCost,
					switchingCost,
				},
				ledgerView: current,
				units,
				incumbentProviderId: undefined,
				chargeSwitching: true,
				unitCostOverride: unitCost,
			});
			if (!priced.eligible)
				return {
					ok: false as const,
					status: "ineligible",
					reason: priced.rejectionReason,
					reservationId,
					providerId,
					dimension,
					ledgerView: clone(current),
				};
			const reservedCost = Math.max(priced.totalCost, estimatedCost);
			if (!Number.isFinite(reservedCost))
				return {
					ok: false as const,
					status: "ineligible",
					reason: "reservation-overflow",
					reservationId,
					providerId,
					dimension,
					ledgerView: clone(current),
				};
			const totalHeld = account
				? addUpper(account.reservedCost ?? 0, reservedCost)
				: 0;
			const totalUnits = account
				? addUpper(account.reservedUnits ?? 0, units)
				: 0;
			if (
				account &&
				(!Number.isFinite(totalHeld) || !Number.isFinite(totalUnits))
			)
				return {
					ok: false as const,
					status: "ineligible",
					reason: "reservation-overflow",
					reservationId,
					providerId,
					dimension,
					ledgerView: clone(current),
				};
			if (
				account &&
				account.budgetCap !== undefined &&
				reservedCost > 0 &&
				(!optionalNonNegativeNumber(account.budgetCap) ||
					!optionalNonNegativeNumber(account.spendToDate ?? 0) ||
					!optionalNonNegativeNumber(account.reservedCost ?? 0) ||
					!exposureWithinBudget(
						units,
						priced.freeUnits,
						unitCost,
						switchingCost,
						estimatedCost,
						account.budgetCap,
						account.spendToDate ?? 0,
						account.reservedCost ?? 0,
					) ||
					moneySumExceeds(
						[account.spendToDate ?? 0, account.reservedCost ?? 0],
						account.budgetCap,
					))
			)
				return {
					ok: false as const,
					status: "ineligible",
					reason: "budget-cap-exceeded",
					reservationId,
					providerId,
					dimension,
					ledgerView: clone(current),
				};
			let consumption: ReservedConsumption = { freeHeadroom: 0, credits: [] };
			if (account) {
				consumption = consumeReservedFreeHeadroom(
					account,
					priced.freeUnits,
					current.asOf,
				);
				if (account.rateHeadroom !== undefined) {
					account.rateHeadroom = subtractAvailable(account.rateHeadroom, units);
					consumption.rateUnits = units;
				}
				if (account.concurrencyHeadroom !== undefined) {
					account.concurrencyHeadroom -= 1;
					consumption.concurrencySlots = 1;
				}
				account.reservedCost = totalHeld;
				account.reservedUnits = totalUnits;
			}
			const committedSeq = advanceLedgerSequence(next.seq);
			const reservation: DispatchReservation = {
				reservationId,
				providerId,
				dimension,
				units,
				expectedSeq,
				committedSeq,
				status: "pending",
				expiresAt,
				consumption,
				reservedCost,
				estimatedCost,
				unitCost,
				switchingCost,
				commandHash,
			};
			if (request.dispatchRequestHash !== undefined)
				reservation.dispatchRequestHash = requireString(
					request.dispatchRequestHash,
					"request.dispatchRequestHash",
				);
			if (request.decisionInputJson !== undefined)
				reservation.decisionInputJson = requireString(
					request.decisionInputJson,
					"request.decisionInputJson",
				);
			next.seq = committedSeq;
			next.reservations = [
				...(Array.isArray(next.reservations) ? next.reservations : []),
				reservation,
			];
			current = next;
			eventLog.push(
				reservationFact(DISPATCH_EVENTS.ReservationReserved, reservation, {
					ledgerSeq: current.seq,
				}),
			);

			return {
				ok: true as const,
				status: "reserved",
				reservationId,
				providerId,
				dimension,
				units,
				expectedSeq,
				committedSeq,
				reservation: clone(reservation),
				ledgerView: clone(current),
			};
		},
		start(request) {
			assertObject(request, "request");
			const reservationId = requireString(
				request.reservationId,
				"request.reservationId",
			);
			const reservation = findReservation(current, reservationId);
			if (
				!reservation ||
				(reservation.status !== "pending" && reservation.status !== "running")
			)
				return {
					ok: false as const,
					status: "not-startable",
					reservationId,
					ledgerView: clone(current),
				};
			if (
				request.committedSeq !== undefined &&
				request.committedSeq !== reservation.committedSeq
			)
				return {
					ok: false as const,
					status: "reservation-fence-mismatch",
					reservationId,
					ledgerView: clone(current),
				};
			if (reservation.status === "running")
				return {
					ok: true as const,
					status: "running",
					replayed: true,
					reservation: clone(reservation),
					ledgerView: clone(current),
				};
			if (
				reservation.expiresAt &&
				current.asOf &&
				Date.parse(reservation.expiresAt) <= Date.parse(current.asOf)
			)
				return {
					ok: false as const,
					status: "reservation-expired",
					reservationId,
					ledgerView: clone(current),
				};
			const next = clone(current);
			const started = findReservation(next, reservationId);
			started.status = "running";
			started.startedSeq = advanceLedgerSequence(next.seq);
			next.seq = started.startedSeq;
			current = next;
			eventLog.push(
				reservationFact(DISPATCH_EVENTS.ReservationStarted, started, {
					ledgerSeq: current.seq,
				}),
			);
			return {
				ok: true as const,
				status: "running",
				reservation: clone(started),
				ledgerView: clone(current),
			};
		},
		confirm(request) {
			assertObject(request, "request");
			const reservationId = requireString(
				request.reservationId,
				"request.reservationId",
			);
			const next = clone(current);
			const reservation = findReservation(next, reservationId);
			if (
				!reservation ||
				(reservation.status !== "pending" && reservation.status !== "running")
			) {
				return {
					ok: false as const,
					status: "not-confirmable",
					reservationId,
					ledgerView: clone(current),
				};
			}
			if (
				reservation.status === "running" &&
				(request.usageFinalized !== true ||
					request.actualCost === undefined ||
					!isJsonString(request.usageEvidenceRef) ||
					request.usageEvidenceRef.length === 0)
			)
				return {
					ok: false as const,
					status: "usage-not-final",
					reservationId,
					ledgerView: clone(current),
				};
			if (
				reservation.status === "pending" &&
				reservation.expiresAt &&
				current.asOf &&
				Date.parse(reservation.expiresAt) <= Date.parse(current.asOf)
			)
				return {
					ok: false as const,
					status: "reservation-expired",
					reservationId,
					ledgerView: clone(current),
				};

			const committedSeq = advanceLedgerSequence(next.seq);
			const actualCost = nonNegativeNumber(
				request.actualCost,
				"request.actualCost",
				reservation.reservedCost ?? 0,
			);
			const account = reservationAccount(next, reservation);
			if (account) {
				const totalSpent = addUpper(account.spendToDate ?? 0, actualCost);
				if (!Number.isFinite(totalSpent))
					return {
						ok: false as const,
						status: "settlement-overflow",
						reservationId,
						ledgerView: clone(current),
					};
				account.reservedCost = subtractUpper(
					account.reservedCost ?? 0,
					reservation.reservedCost ?? 0,
				);
				account.spendToDate = totalSpent;
				account.reservedUnits = subtractUpper(
					account.reservedUnits ?? 0,
					reservation.units,
				);
				if (account.concurrencyHeadroom !== undefined)
					account.concurrencyHeadroom +=
						reservation.consumption?.concurrencySlots ?? 0;
			}
			reservation.status = "confirmed";
			reservation.actualCost = actualCost;
			if (request.usageEvidenceRef !== undefined)
				reservation.usageEvidenceRef = requireString(
					request.usageEvidenceRef,
					"request.usageEvidenceRef",
				);
			reservation.confirmedSeq = committedSeq;
			if (request.providerUsageSeq !== undefined) {
				reservation.providerUsageSeq = requireNonNegativeInteger(
					request.providerUsageSeq,
					"request.providerUsageSeq",
				);
			}
			next.seq = committedSeq;
			current = next;
			eventLog.push(
				reservationFact(DISPATCH_EVENTS.ReservationConfirmed, reservation, {
					ledgerSeq: current.seq,
					providerUsageSeq: reservation.providerUsageSeq,
				}),
			);

			return {
				ok: true as const,
				status: "confirmed",
				reservationId,
				committedSeq,
				reservation: clone(reservation),
				budgetExceeded:
					account?.budgetCap !== undefined &&
					optionalNonNegativeNumber(account.budgetCap) &&
					moneySumExceeds(
						[account.spendToDate ?? 0, account.reservedCost ?? 0],
						account.budgetCap,
					),
				ledgerView: clone(current),
			};
		},
		release(request) {
			assertObject(request, "request");
			const reservationId = requireString(
				request.reservationId,
				"request.reservationId",
			);
			const reason = requireString(
				request.reason ?? "released",
				"request.reason",
			);
			return releaseReservation({
				reservationId,
				reason,
				eventType: DISPATCH_EVENTS.ReservationReleased,
			});
		},
		expire(request) {
			assertObject(request, "request");
			const now = requireInstant(request.now, "request.now");
			if (current.asOf && Date.parse(now) < Date.parse(current.asOf))
				throw new TypeError("request.now must not precede ledger.asOf");
			const advancesTime =
				!current.asOf || Date.parse(now) > Date.parse(current.asOf);
			const expiredIds = (current.reservations ?? [])
				.filter((reservation) => reservation.status === "pending")
				.filter(
					(reservation) =>
						reservation.expiresAt &&
						Date.parse(reservation.expiresAt) <= Date.parse(now),
				)
				.map((reservation) => reservation.reservationId);
			advanceLedgerSequence(
				current.seq,
				expiredIds.length + (advancesTime ? 1 : 0),
			);
			if (advancesTime) {
				current = {
					...current,
					asOf: now,
					seq: advanceLedgerSequence(current.seq),
				};
				eventLog.push({
					type: DISPATCH_EVENTS.LedgerTimeAdvanced,
					data: { asOf: now, ledgerSeq: current.seq },
				});
			}
			const releases = expiredIds.map((reservationId) =>
				releaseReservation({
					reservationId,
					reason: "expired",
					eventType: DISPATCH_EVENTS.ReservationExpired,
				}),
			);

			return {
				released: releases.filter((release) => release.ok).length,
				releases,
				ledgerView: clone(current),
			};
		},
	};
}

export type ReservationLedger = ReturnType<typeof createReservationLedger>;

export function decideAndReserveDispatch(request) {
	assertObject(request, "request");
	const reservationLedger = request.reservationLedger;
	if (
		!reservationLedger ||
		!(reservationLedger.snapshot instanceof Function) ||
		!(reservationLedger.reserve instanceof Function)
	) {
		throw new TypeError(
			"request.reservationLedger must be a reservation ledger",
		);
	}

	const maxAttempts = requirePositiveInteger(
		request.maxAttempts ?? 3,
		"request.maxAttempts",
	);
	const registry = parseRegistry(request.registry);
	const requestHash = stableHash({
		category: requireCategory(request.category),
		dispatchId: requireString(request.dispatchId, "request.dispatchId"),
		objective: requireObjective(request.objective ?? DEFAULT_OBJECTIVE),
		units: requirePositiveNumber(request.units ?? 1, "request.units"),
		estimatedCost: nonNegativeNumber(
			request.estimatedCost,
			"request.estimatedCost",
			0,
		),
		incumbentProviderId: request.incumbentProviderId,
		hysteresis: parseHysteresis(request.hysteresis),
		reservationExpiresAt: optionalInstant(
			request.reservationExpiresAt,
			"request.reservationExpiresAt",
		),
		providers: registry.records.map((record) => record.source),
	});
	const existingSnapshot = reservationLedger.snapshot();
	if (
		(existingSnapshot.reservations ?? []).some(
			(reservation) =>
				reservation.status !== "released" &&
				reservation.status !== "expired" &&
				reservation.decisionInputJson !== undefined &&
				!reservationMatchesReplay(reservation),
		)
	)
		return failedDecision({
			objective: request.objective ?? "maximize-credits",
			reason: "ledger-reconciliation-required",
		});
	const existing = findReservation(
		existingSnapshot,
		request.reservationId ?? `reserve-${request.dispatchId}`,
	);
	if (existing) {
		if (
			existing.dispatchRequestHash !== requestHash ||
			!existing.decisionInputJson
		)
			return failedDecision({
				objective: request.objective ?? DEFAULT_OBJECTIVE,
				reason: "reservation-id-conflict",
			});
		if (
			existing.status !== "pending" ||
			(existing.expiresAt &&
				existingSnapshot.asOf &&
				Date.parse(existing.expiresAt) <= Date.parse(existingSnapshot.asOf))
		)
			return failedDecision({
				objective: request.objective ?? DEFAULT_OBJECTIVE,
				reason: "reservation-terminal-or-expired",
			});
		const decision = replayDispatchDecision(
			JSON.parse(existing.decisionInputJson),
		);
		if (
			!decision.ok ||
			!optionalNonNegativeNumber(existing.reservedCost) ||
			existing.reservedCost <
				nonNegativeNumber(request.estimatedCost, "request.estimatedCost", 0)
		)
			return failedDecision({
				objective: request.objective ?? "maximize-credits",
				reason: "reservation-replay-scope-or-cost-conflict",
			});
		return {
			...decision,
			reservation: {
				ok: true,
				status: "reserved",
				replayed: true,
				reservationId: existing.reservationId,
				committedSeq: existing.committedSeq,
				reservation: existing,
				ledgerView: existingSnapshot,
			},
			attempts: [],
		};
	}
	let ledgerView = request.ledgerView
		? parseCreditLedgerView(request.ledgerView)
		: reservationLedger.snapshot();
	const attempts: {
		attempt: number;
		status: string;
		selectedProvider: string;
		expectedSeq: LedgerSequence;
		actualSeq: LedgerSequence;
	}[] = [];

	for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
		const funded = registry.records.filter(
			(record) =>
				record.category === request.category &&
				findLedgerAccount(ledgerView, record.providerId, record.dimension),
		);
		if (funded.length === 0)
			return {
				...failedDecision({
					objective: request.objective ?? DEFAULT_OBJECTIVE,
					reason: "no matching provider account for reservation",
				}),
				attempts,
			};
		const decision = decideDispatch({
			...request,
			registry: createDispatcherRegistry(funded.map((record) => record.source)),
			ledgerView,
			reservationId: request.reservationId ?? `reserve-${request.dispatchId}`,
		});
		if (!decision.ok) {
			return {
				...decision,
				attempts,
			};
		}

		const selectedRecord = funded.find(
			(record) => record.providerId === decision.selectedProvider,
		);
		if (!selectedRecord)
			return {
				...failedDecision({
					objective: decision.objective,
					reason: "selected provider missing from funded accounts",
				}),
				attempts,
			};
		const selectedCost = decision.ranking.find(
			(candidate) => candidate.providerId === decision.selectedProvider,
		);
		const dimension = selectedRecord.dimension;
		const accountPrice = findLedgerAccount(
			ledgerView,
			decision.selectedProvider,
			dimension,
		)?.listUnitCost;
		const reservation = reservationLedger.reserve({
			providerId: decision.selectedProvider,
			dimension,
			units: request.units ?? 1,
			expectedSeq: ledgerView.seq,
			reservationId: decision.dispatchEvent.data.ledgerInput.reservationId,
			expiresAt: request.reservationExpiresAt,
			unitCost: optionalNonNegativeNumber(accountPrice)
				? accountPrice
				: selectedRecord.listUnitCost,
			switchingCost: selectedCost?.switchingCost ?? 0,
			estimatedCost: request.estimatedCost,
			dispatchRequestHash: requestHash,
			decisionInputJson: JSON.stringify(decision.replayInput),
		});
		attempts.push({
			attempt,
			status: reservation.status,
			selectedProvider: decision.selectedProvider,
			expectedSeq: ledgerView.seq,
			actualSeq: reservation.actualSeq ?? reservation.committedSeq,
		});

		if (reservation.ok) {
			return {
				...decision,
				reservation,
				attempts,
			};
		}
		if (reservation.status !== "cas-conflict")
			return {
				...failedDecision({
					objective: decision.objective,
					reason: `reservation refused: ${reservation.status}`,
				}),
				reservation,
				attempts,
			};

		ledgerView = reservation.ledgerView;
	}

	return {
		ok: false as const,
		schema: DISPATCHER_SCHEMA_VERSION,
		objective: request.objective ?? DEFAULT_OBJECTIVE,
		reason: `reservation CAS failed after ${maxAttempts} attempts`,
		ranking: [],
		attempts,
	};
}

export function replayDispatchDecision(replayInput) {
	assertObject(replayInput, "replayInput");
	return decideDispatch({
		...clone(replayInput),
		registry: createDispatcherRegistry(replayInput.candidates ?? []),
	});
}

function reservationMatchesReplay(reservation: DispatchReservation): boolean {
	try {
		const decision = replayDispatchDecision(
			JSON.parse(reservation.decisionInputJson ?? ""),
		);
		if (!decision.ok) return false;
		const selected = decision.ranking.find(
			(candidate) => candidate.providerId === decision.selectedProvider,
		);
		const estimate = reservation.estimatedCost ?? 0;
		return (
			selected !== undefined &&
			decision.selectedProvider === reservation.providerId &&
			selected.dimension === reservation.dimension &&
			decision.replayInput.units === reservation.units &&
			decision.dispatchEvent.data.ledgerInput.reservationId ===
				reservation.reservationId &&
			decision.dispatchEvent.data.ledgerInput.seq === reservation.expectedSeq &&
			optionalNonNegativeNumber(reservation.reservedCost) &&
			optionalNonNegativeNumber(estimate) &&
			reservation.reservedCost >= selected.totalCost &&
			reservation.reservedCost >= estimate
		);
	} catch {
		return false;
	}
}

export function decidePlacement(request) {
	assertObject(request, "request");
	const objective = requireObjective(request.objective ?? DEFAULT_OBJECTIVE);
	const resourceId = requireString(request.resourceId, "request.resourceId");
	const resourceType = requireString(
		request.resourceType,
		"request.resourceType",
	);
	const units = requirePositiveNumber(request.units ?? 1, "request.units");
	const ledgerView = parseCreditLedgerView(request.ledgerView);
	const rejectedCandidates: { definitionId: string; reason: string }[] = [];
	const candidates = [];

	for (const candidate of request.candidates ?? []) {
		const parsed = parsePlacementCandidate(candidate);
		if (!parsed.registered) {
			rejectedCandidates.push({
				definitionId: parsed.definitionId,
				reason: "candidate is not registered",
			});
			continue;
		}
		if (parsed.resourceType !== resourceType) {
			rejectedCandidates.push({
				definitionId: parsed.definitionId,
				reason: `resourceType ${parsed.resourceType} does not match ${resourceType}`,
			});
			continue;
		}
		candidates.push(parsed);
	}

	if (candidates.length === 0) {
		return failedDecision({
			objective,
			reason: `no registered ${resourceType} placement candidates`,
			rejectedCandidates,
		});
	}

	const ranked = rankCreditCandidates({
		objective,
		candidates,
		ledgerView,
		units,
		incumbentProviderId: request.incumbentProviderId,
	});
	const winner = ranked.find((candidate) => candidate.eligible);
	if (!winner)
		return {
			...failedDecision({
				objective,
				reason: "no eligible placement candidates within budget and capacity",
				rejectedCandidates,
			}),
			ranking: publicPlacementRanking(ranked),
		};
	const tiedDefinitionIds = ranked
		.filter((candidate) => compareDecisionVector(candidate, winner) === 0)
		.map((candidate) => candidate.definitionId);
	const ranking = publicPlacementRanking(ranked);
	const matchEvent: DispatchFact = {
		type: DISPATCH_EVENTS.MatchDecided,
		data: {
			resourceId,
			winner: winner.definitionId,
			ranking,
			rejectedCandidates,
			objective,
			tie: tiedDefinitionIds.length > 1,
			catalogContentHash: parseHashRef(
				request.catalogContentHash ??
					stableHash({
						resourceType,
						candidates: candidates.map((candidate) => candidate.source),
					}),
			),
		},
	};

	return {
		ok: true as const,
		schema: DISPATCHER_SCHEMA_VERSION,
		objective,
		winner: winner.definitionId,
		selectedProvider: winner.providerId,
		ranking,
		rejectedCandidates,
		tiedDefinitionIds,
		matchEvent,
	};
}

function rankCreditCandidates({
	objective,
	candidates,
	ledgerView,
	units,
	compareStrings = compareCodeUnits,
	minimumReservationCost = 0,
	incumbentProviderId,
}) {
	return candidates
		.map((candidate) =>
			rankCreditCandidate({
				objective,
				candidate,
				ledgerView,
				units,
				minimumReservationCost,
				compareStrings,
				incumbentProviderId,
			}),
		)
		.sort((left, right) => compareRankedCandidates(left, right, compareStrings))
		.map((candidate, index) => ({
			...candidate,
			rank: index + 1,
		}));
}

function applyHysteresis(ranked, hysteresis: HysteresisInput | null) {
	if (!hysteresis) {
		return {
			ranked,
			public: {
				held: false,
				input: null,
			},
		};
	}

	const rawWinner = ranked[0];
	const incumbent = ranked.find(
		(candidate) => candidate.providerId === hysteresis.incumbentProviderId,
	);
	if (
		!rawWinner ||
		!incumbent ||
		rawWinner.providerId === incumbent.providerId
	) {
		return {
			ranked,
			public: {
				held: false,
				input: hysteresis,
				rawWinner: rawWinner?.providerId ?? null,
				incumbentProviderId: hysteresis.incumbentProviderId,
			},
		};
	}
	if (incumbent.budgetExceeded) {
		return {
			ranked,
			public: {
				held: false,
				input: hysteresis,
				rawWinner: rawWinner.providerId,
				incumbentProviderId: incumbent.providerId,
				reason: "incumbent-budget-exceeded",
			},
		};
	}

	const savings = roundCost(incumbent.totalCost - rawWinner.totalCost);
	const durationMs = dwellDurationMs(hysteresis.dwellWindow);
	const sustained =
		durationMs === 0 ||
		(hysteresis.challengerProviderId === rawWinner.providerId &&
			hysteresis.savingsSince !== undefined &&
			Date.parse(hysteresis.observedAt) - Date.parse(hysteresis.savingsSince) >=
				durationMs);
	if (savings >= hysteresis.minimumSavings && sustained) {
		return {
			ranked,
			public: {
				held: false,
				input: hysteresis,
				rawWinner: rawWinner.providerId,
				incumbentProviderId: incumbent.providerId,
				savings,
			},
		};
	}

	const heldIncumbent = {
		...incumbent,
		rationale: [
			incumbent.rationale,
			`hysteresis-held rawWinner=${rawWinner.providerId}`,
			`savings=${savings}`,
			`minimumSavings=${hysteresis.minimumSavings}`,
			`dwellWindow=${hysteresis.dwellWindow}`,
			`observedAt=${hysteresis.observedAt}`,
		].join("; "),
	};
	const heldChallenger = {
		...rawWinner,
		rationale: [
			rawWinner.rationale,
			`hysteresis-challenger-held incumbent=${incumbent.providerId}`,
			`savings=${savings}`,
			`minimumSavings=${hysteresis.minimumSavings}`,
		].join("; "),
	};
	const byProvider = new Map([
		[heldIncumbent.providerId, heldIncumbent],
		[heldChallenger.providerId, heldChallenger],
	]);
	const reranked = [
		heldIncumbent,
		...ranked
			.filter((candidate) => candidate.providerId !== incumbent.providerId)
			.map((candidate) => byProvider.get(candidate.providerId) ?? candidate),
	].map((candidate, index) => ({
		...candidate,
		rank: index + 1,
	}));

	return {
		ranked: reranked,
		public: {
			held: true,
			input: hysteresis,
			rawWinner: rawWinner.providerId,
			incumbentProviderId: incumbent.providerId,
			savings,
			reason:
				savings < hysteresis.minimumSavings
					? "savings-below-threshold"
					: "dwell-not-satisfied",
		},
	};
}

function rankCreditCandidate({
	objective = "min-cost",
	candidate,
	ledgerView,
	units,
	incumbentProviderId,
	chargeSwitching = false,
	unitCostOverride = undefined,
	minimumReservationCost = 0,
	compareStrings = compareCodeUnits,
}) {
	const account = findLedgerAccount(
		ledgerView,
		candidate.providerId,
		candidate.dimension,
	);
	const credit = creditFactsFor(account, candidate, ledgerView.asOf);
	const listUnitCost = unitCostOverride ?? credit.listUnitCost;
	const freeUnits = credit.valid
		? Math.min(
				units,
				credit.freeHeadroom,
				credit.rateHeadroom,
				credit.concurrencyHeadroom > 0 ? LARGE_SCORE : 0,
			)
		: 0;
	const paidUnits = subtractUpper(units, freeUnits);
	const switchingCost =
		chargeSwitching ||
		(incumbentProviderId && candidate.providerId !== incumbentProviderId)
			? nonNegativeNumber(candidate.switchingCost, "candidate.switchingCost", 0)
			: 0;
	const baseCost = costForUnits(units, freeUnits, listUnitCost, 0);
	const totalCost = costForUnits(units, freeUnits, listUnitCost, switchingCost);
	const budgetExceeded =
		account?.budgetCap !== undefined &&
		optionalNonNegativeNumber(account.budgetCap) &&
		optionalNonNegativeNumber(account.spendToDate ?? 0) &&
		optionalNonNegativeNumber(account.reservedCost ?? 0)
			? !exposureWithinBudget(
					units,
					freeUnits,
					listUnitCost,
					switchingCost,
					minimumReservationCost,
					account.budgetCap,
					account.spendToDate ?? 0,
					account.reservedCost ?? 0,
				)
			: Math.max(totalCost, minimumReservationCost) > credit.budgetHeadroom;
	const hardBudgetInvalid =
		account?.budgetCap !== undefined &&
		(!credit.valid || !optionalNonNegativeNumber(account.reservedCost ?? 0));
	const capacityExceeded =
		account !== null &&
		((account.rateHeadroom !== undefined &&
			(!optionalNonNegativeNumber(account.rateHeadroom) ||
				units > account.rateHeadroom)) ||
			(account.concurrencyHeadroom !== undefined &&
				(!Number.isInteger(account.concurrencyHeadroom) ||
					account.concurrencyHeadroom < 1)));
	const eligible = !budgetExceeded && !hardBudgetInvalid && !capacityExceeded;
	const rejectionReason = hardBudgetInvalid
		? "invalid-hard-budget-facts"
		: budgetExceeded
			? "budget-cap-exceeded"
			: capacityExceeded
				? "capacity-exceeded"
				: undefined;
	const rankedMarginalCost = totalCost / units;
	const effectiveMarginalCost = roundCost(rankedMarginalCost);
	const freeButNotDepletable =
		credit.valid && credit.freeHeadroom > 0 && freeUnits === 0;
	const nextCreditExpiresAt = credit.valid
		? nextCreditExpiry(account, ledgerView.asOf, compareStrings)
		: null;
	const concurrencyScore = Number.isFinite(credit.concurrencyHeadroom)
		? credit.concurrencyHeadroom
		: LARGE_SCORE;
	const expiryScore =
		freeUnits > 0 && nextCreditExpiresAt
			? Date.parse(nextCreditExpiresAt)
			: LARGE_SCORE;
	const rationale = rationaleFor({
		objective,
		credit,
		ledgerView,
		freeUnits,
		paidUnits,
		switchingCost,
		freeButNotDepletable,
		budgetExceeded,
	});

	const paidOnly = freeUnits === 0 ? 1 : 0;
	const byObjective =
		objective === "maximize-credits"
			? [paidOnly, rankedMarginalCost]
			: [rankedMarginalCost, paidOnly];
	const decisionVector = [
		eligible ? 0 : 1,
		...byObjective,
		expiryScore,
		-concurrencyScore,
		listUnitCost,
		switchingCost,
	];

	return {
		...candidate,
		totalCost,
		baseCost,
		listUnitCost,
		effectiveMarginalCost,
		freeUnits,
		paidUnits,
		switchingCost,
		budgetExceeded,
		eligible,
		rejectionReason,
		creditFacts: credit.status,
		nextCreditExpiresAt,
		objectiveScore: effectiveMarginalCost,
		rationale,
		decisionVector,
		rankVector: [
			...decisionVector,
			candidate.providerId,
			candidate.definitionId ?? candidate.providerId,
		],
	};
}

function creditFactsFor(
	account: CreditAccount | null,
	candidate,
	asOf?: string,
) {
	if (!account) {
		return {
			status: "missing" as CreditFacts,
			valid: false,
			listUnitCost: nonNegativeNumber(
				candidate.listUnitCost,
				"candidate.listUnitCost",
				LARGE_SCORE,
			),
			freeHeadroom: 0,
			rateHeadroom: 0,
			concurrencyHeadroom: 0,
			budgetHeadroom: LARGE_SCORE,
		};
	}

	const listUnitCost = optionalNonNegativeNumber(account.listUnitCost)
		? account.listUnitCost
		: nonNegativeNumber(
				candidate.listUnitCost,
				"candidate.listUnitCost",
				LARGE_SCORE,
			);
	const freeHeadroom = freeHeadroomFor(account, asOf);
	const rateHeadroom =
		account.rateHeadroom === undefined ? LARGE_SCORE : account.rateHeadroom;
	const concurrencyHeadroom =
		account.concurrencyHeadroom === undefined
			? LARGE_SCORE
			: account.concurrencyHeadroom;
	const budgetHeadroom = budgetHeadroomFor(account);
	const valid = [
		listUnitCost,
		freeHeadroom,
		rateHeadroom,
		concurrencyHeadroom,
		budgetHeadroom,
	].every(optionalNonNegativeNumber);

	if (!valid) {
		return {
			status: "invalid" as CreditFacts,
			valid: false,
			listUnitCost: nonNegativeNumber(
				candidate.listUnitCost,
				"candidate.listUnitCost",
				LARGE_SCORE,
			),
			freeHeadroom: 0,
			rateHeadroom: 0,
			concurrencyHeadroom: 0,
			budgetHeadroom: LARGE_SCORE,
		};
	}

	return {
		status: (freeHeadroom > 0 ? "present" : "present-empty") as CreditFacts,
		valid: true,
		listUnitCost,
		freeHeadroom,
		rateHeadroom,
		concurrencyHeadroom,
		budgetHeadroom,
	};
}

function freeHeadroomFor(account: CreditAccount, asOf?: string) {
	if (
		account.freeHeadroom !== undefined &&
		!optionalNonNegativeNumber(account.freeHeadroom)
	)
		return Number.NaN;
	if (!Array.isArray(account.credits) || account.credits.length === 0)
		return account.freeHeadroom ?? 0;
	const allGrants: number[] = [];
	const liveGrants: number[] = [];
	for (const credit of account.credits) {
		if (!optionalNonNegativeNumber(credit?.freeHeadroom)) return Number.NaN;
		allGrants.push(credit.freeHeadroom);
		if (grantIsLive(credit, asOf)) liveGrants.push(credit.freeHeadroom);
	}
	return availableCredits(account.freeHeadroom, allGrants, liveGrants);
}

function grantIsLive(credit: CreditGrant, asOf?: string): boolean {
	const expiry = grantExpiry(credit);
	return (
		expiry === undefined ||
		(asOf !== undefined &&
			!Number.isNaN(Date.parse(expiry)) &&
			Date.parse(expiry) > Date.parse(asOf))
	);
}

function grantExpiry(credit: CreditGrant): string | undefined {
	return [credit.expiresAt, credit.windowEnd]
		.filter((value) => value !== undefined)
		.sort((left, right) => Date.parse(left) - Date.parse(right))[0];
}

function nextCreditExpiry(
	account: CreditAccount | null,
	asOf: string | undefined,
	compareStrings: (left: string, right: string) => number,
) {
	const expiries = (account?.credits ?? [])
		.filter(
			(credit) =>
				optionalNonNegativeNumber(credit?.freeHeadroom) &&
				credit.freeHeadroom > 0 &&
				grantIsLive(credit, asOf),
		)
		.map(grantExpiry)
		.filter((value) => isJsonString(value) && !Number.isNaN(Date.parse(value)))
		.sort(
			(left, right) =>
				Date.parse(left) - Date.parse(right) || compareStrings(left, right),
		);
	return expiries[0] ?? null;
}

function budgetHeadroomFor(account: CreditAccount) {
	if (account.budgetCap === undefined && account.spendToDate === undefined) {
		return LARGE_SCORE;
	}
	const budgetCap =
		account.budgetCap === undefined ? LARGE_SCORE : account.budgetCap;
	const spendToDate =
		account.spendToDate === undefined ? 0 : account.spendToDate;
	if (
		!optionalNonNegativeNumber(budgetCap) ||
		!optionalNonNegativeNumber(spendToDate)
	) {
		return Number.NaN;
	}
	const reservedCost = account.reservedCost ?? 0;
	if (!optionalNonNegativeNumber(reservedCost)) return Number.NaN;
	return remainingMoney(budgetCap, spendToDate, reservedCost);
}

function compareRankedCandidates(
	left,
	right,
	compareStrings: (left: string, right: string) => number,
) {
	for (
		let index = 0;
		index < Math.max(left.rankVector.length, right.rankVector.length);
		index += 1
	) {
		const leftValue = left.rankVector[index];
		const rightValue = right.rankVector[index];
		if (isJsonString(leftValue) || isJsonString(rightValue)) {
			const comparison = compareStrings(
				String(leftValue ?? ""),
				String(rightValue ?? ""),
			);
			if (comparison !== 0) return comparison;
			continue;
		}
		if ((leftValue ?? LARGE_SCORE) < (rightValue ?? LARGE_SCORE)) return -1;
		if ((leftValue ?? LARGE_SCORE) > (rightValue ?? LARGE_SCORE)) return 1;
	}
	return 0;
}

function compareDecisionVector(left, right) {
	for (
		let index = 0;
		index < Math.max(left.decisionVector.length, right.decisionVector.length);
		index += 1
	) {
		const leftValue = left.decisionVector[index] ?? LARGE_SCORE;
		const rightValue = right.decisionVector[index] ?? LARGE_SCORE;
		if (leftValue < rightValue) return -1;
		if (leftValue > rightValue) return 1;
	}
	return 0;
}

function publicDispatchRanking(ranked) {
	return ranked.map((candidate) => ({
		providerId: candidate.providerId,
		category: candidate.category,
		dimension: candidate.dimension,
		rank: candidate.rank,
		effectiveMarginalCost: candidate.effectiveMarginalCost,
		totalCost: candidate.totalCost,
		freeUnits: candidate.freeUnits,
		paidUnits: candidate.paidUnits,
		switchingCost: candidate.switchingCost,
		budgetExceeded: candidate.budgetExceeded,
		...(!candidate.eligible
			? { eligible: false, rejectionReason: candidate.rejectionReason }
			: undefined),
		creditFacts: candidate.creditFacts,
		nextCreditExpiresAt: candidate.nextCreditExpiresAt,
		rationale: candidate.rationale,
	}));
}

function publicPlacementRanking(ranked) {
	return ranked.map((candidate) => ({
		definitionId: candidate.definitionId,
		region: candidate.region,
		specificity: candidate.specificity,
		priority: candidate.priority,
		objectiveScore: candidate.objectiveScore,
		rank: candidate.rank,
		rationale: candidate.rationale,
	}));
}

function rationaleFor({
	objective,
	credit,
	ledgerView,
	freeUnits,
	paidUnits,
	switchingCost,
	freeButNotDepletable,
	budgetExceeded,
}) {
	const parts = [
		`objective=${objective}`,
		`ledgerSeq=${ledgerView.seq}`,
		`credit-facts=${credit.status}`,
		`freeUnits=${freeUnits}`,
		`paidUnits=${paidUnits}`,
		`switchingCost=${switchingCost}`,
	];
	if (freeButNotDepletable) {
		parts.push("free-tier-not-depletable");
	}
	if (credit.budgetHeadroom < LARGE_SCORE && paidUnits > 0 && budgetExceeded) {
		parts.push("budget-cap-exceeded");
	}
	return parts.join("; ");
}

function findLedgerAccount(
	ledgerView: CreditLedgerView,
	providerId: string,
	dimension: string,
): CreditAccount | null {
	return (
		(ledgerView.accounts ?? []).find(
			(account) =>
				account?.providerId === providerId && account?.dimension === dimension,
		) ?? null
	);
}

function parseDispatchProvider(provider) {
	assertObject(provider, "provider");
	const category = requireCategory(provider.category);
	const id = requireString(provider.id ?? provider.providerId, "provider.id");
	const providerId = requireString(
		provider.providerId ?? id,
		"provider.providerId",
	);
	return {
		id,
		providerId,
		definitionId: id,
		category,
		registered: provider.registered !== false,
		dimension: provider.dimension ?? CATEGORY_DIMENSIONS[category],
		listUnitCost: nonNegativeNumber(
			provider.listUnitCost,
			"provider.listUnitCost",
			0,
		),
		switchingCost: nonNegativeNumber(
			provider.switchingCost ?? 0,
			"provider.switchingCost",
			0,
		),
		source: clone(provider),
	};
}

function parsePlacementCandidate(candidate) {
	assertObject(candidate, "candidate");
	const definitionId = requireString(
		candidate.definitionId ?? candidate.id,
		"candidate.definitionId",
	);
	const providerId = requireString(
		candidate.providerId ?? definitionId,
		"candidate.providerId",
	);
	return {
		definitionId,
		providerId,
		category: "placement",
		registered: candidate.registered !== false,
		resourceType: requireString(
			candidate.resourceType,
			"candidate.resourceType",
		),
		dimension: requireString(candidate.dimension, "candidate.dimension"),
		listUnitCost: nonNegativeNumber(
			candidate.listUnitCost,
			"candidate.listUnitCost",
			0,
		),
		specificity: Number.isFinite(candidate.specificity)
			? candidate.specificity
			: 0,
		priority: Number.isInteger(candidate.priority) ? candidate.priority : 0,
		region:
			isJsonString(candidate.region) && candidate.region.length > 0
				? candidate.region
				: undefined,
		switchingCost: nonNegativeNumber(
			candidate.switchingCost ?? 0,
			"candidate.switchingCost",
			0,
		),
		source: clone(candidate),
	};
}

function parseRegistry(registry) {
	if (Array.isArray(registry)) {
		return createDispatcherRegistry(registry);
	}
	if (
		!registry ||
		!(registry.byCategory instanceof Map) ||
		!Array.isArray(registry.records)
	) {
		throw new TypeError("request.registry must be a Dispatcher registry");
	}
	return registry;
}

export function parseCreditLedgerView(ledgerView): CreditLedgerView {
	if (!ledgerView || !isJsonObject(ledgerView) || Array.isArray(ledgerView)) {
		throw new TypeError("ledgerView must be a CreditLedgerView snapshot");
	}
	if (ledgerView.view !== "CreditLedgerView") {
		throw new TypeError("ledgerView.view must be CreditLedgerView");
	}
	requireLedgerSequence(ledgerView.seq, "ledgerView.seq");
	if (!Array.isArray(ledgerView.accounts)) {
		throw new TypeError("ledgerView.accounts must be an array");
	}
	if (ledgerView.asOf !== undefined)
		requireInstant(ledgerView.asOf, "ledgerView.asOf");
	const accountKeys = new Set<string>();
	for (const account of ledgerView.accounts) {
		assertObject(account, "ledgerView.account");
		const key = canonicalJson([
			requireString(account.providerId, "account.providerId"),
			requireString(account.dimension, "account.dimension"),
		]);
		if (accountKeys.has(key)) throw new TypeError("duplicate ledger account");
		accountKeys.add(key);
		const grantIds = new Set<string>();
		for (const grant of account.credits ?? []) {
			assertObject(grant, "account.credit");
			const id = requireString(grant.creditId, "credit.creditId");
			if (grantIds.has(id)) throw new TypeError("duplicate credit grant id");
			grantIds.add(id);
			if (grant.expiresAt !== undefined)
				requireInstant(grant.expiresAt, "credit.expiresAt");
			if (grant.windowEnd !== undefined)
				requireInstant(grant.windowEnd, "credit.windowEnd");
		}
	}
	const reservationIds = new Set<string>();
	for (const reservation of ledgerView.reservations ?? []) {
		assertObject(reservation, "ledgerView.reservation");
		const id = requireString(
			reservation.reservationId,
			"reservation.reservationId",
		);
		if (reservationIds.has(id)) throw new TypeError("duplicate reservation id");
		reservationIds.add(id);
		const providerId = requireString(
			reservation.providerId,
			"reservation.providerId",
		);
		const dimension = requireString(
			reservation.dimension,
			"reservation.dimension",
		);
		if (
			(reservation.status === "pending" || reservation.status === "running") &&
			!accountKeys.has(canonicalJson([providerId, dimension]))
		)
			throw new TypeError(
				"outstanding reservation has no matching provider account",
			);
		requirePositiveNumber(reservation.units, "reservation.units");
		requireLedgerSequence(reservation.expectedSeq, "reservation.expectedSeq");
		requireLedgerSequence(reservation.committedSeq, "reservation.committedSeq");
		for (const key of ["startedSeq", "confirmedSeq", "releasedSeq"]) {
			if (reservation[key] !== undefined)
				requireLedgerSequence(reservation[key], `reservation.${key}`);
		}
		if (reservation.providerUsageSeq !== undefined) {
			requireNonNegativeInteger(
				reservation.providerUsageSeq,
				"reservation.providerUsageSeq",
			);
		}
		if (
			!["pending", "running", "confirmed", "released", "expired"].includes(
				reservation.status,
			)
		)
			throw new TypeError("invalid reservation status");
		if (reservation.consumption !== undefined)
			validateReservationConsumption(
				reservation.consumption,
				reservation.units,
			);
		if (reservation.reservedCost !== undefined)
			nonNegativeNumber(
				reservation.reservedCost,
				"reservation.reservedCost",
				0,
			);
	}
	for (const account of ledgerView.accounts) {
		const holds = (ledgerView.reservations ?? []).filter(
			(reservation) =>
				reservation.providerId === account.providerId &&
				reservation.dimension === account.dimension &&
				(reservation.status === "pending" || reservation.status === "running"),
		);
		if (
			account.budgetCap !== undefined &&
			holds.some((hold) => hold.reservedCost === undefined)
		)
			throw new TypeError(
				"hard budget requires priced outstanding reservations",
			);
		if (
			holds.length > 0 &&
			optionalNonNegativeNumber(account.reservedCost ?? 0) &&
			moneySumExceeds(
				holds.map((hold) => hold.reservedCost ?? 0),
				account.reservedCost ?? 0,
			)
		)
			throw new TypeError(
				"account reservedCost omits outstanding reservation exposure",
			);
	}
	return clone(ledgerView);
}

function validateReservationConsumption(consumption, units: number): void {
	assertObject(consumption, "reservation.consumption");
	for (const key of ["freeHeadroom", "rateUnits"]) {
		const amount = consumption[key];
		if (
			amount !== undefined &&
			(!optionalNonNegativeNumber(amount) || amount > units)
		)
			throw new TypeError(
				`reservation.consumption.${key} exceeds reserved units or is invalid`,
			);
	}
	if (
		consumption.concurrencySlots !== undefined &&
		(!Number.isInteger(consumption.concurrencySlots) ||
			consumption.concurrencySlots < 0 ||
			consumption.concurrencySlots > 1)
	)
		throw new TypeError(
			"reservation.consumption.concurrencySlots must be zero or one",
		);
	if (consumption.credits === undefined) return;
	if (!Array.isArray(consumption.credits))
		throw new TypeError("reservation.consumption.credits must be an array");
	const creditIds = new Set<string>();
	let remaining = units;
	for (const credit of consumption.credits) {
		assertObject(credit, "reservation.consumption.credit");
		const creditId = requireString(
			credit.creditId,
			"reservation.consumption.creditId",
		);
		if (creditIds.has(creditId))
			throw new TypeError("duplicate reservation.consumption credit");
		creditIds.add(creditId);
		const used = requirePositiveNumber(
			credit.units,
			"reservation.consumption.credit units",
		);
		if (used > remaining)
			throw new TypeError(
				"reservation.consumption credits exceed reserved units",
			);
		remaining = subtractUpper(remaining, used);
	}
}

function parseHysteresis(hysteresis): HysteresisInput | null {
	if (hysteresis === undefined || hysteresis === null) return null;
	assertObject(hysteresis, "request.hysteresis");
	dwellDurationMs(hysteresis.dwellWindow);
	const observedAt = requireInstant(
		hysteresis.observedAt,
		"request.hysteresis.observedAt",
	);
	const savingsSince =
		hysteresis.savingsSince === undefined
			? undefined
			: requireInstant(
					hysteresis.savingsSince,
					"request.hysteresis.savingsSince",
				);
	if (savingsSince && Date.parse(savingsSince) > Date.parse(observedAt))
		throw new TypeError("savingsSince must not follow observedAt");
	const parsed: HysteresisInput = {
		incumbentProviderId: requireString(
			hysteresis.incumbentProviderId,
			"request.hysteresis.incumbentProviderId",
		),
		minimumSavings: nonNegativeNumber(
			hysteresis.minimumSavings ?? 0,
			"request.hysteresis.minimumSavings",
			0,
		),
		dwellWindow: requireString(
			hysteresis.dwellWindow,
			"request.hysteresis.dwellWindow",
		),
		observedAt,
	};
	if (savingsSince) parsed.savingsSince = savingsSince;
	if (hysteresis.challengerProviderId !== undefined)
		parsed.challengerProviderId = requireString(
			hysteresis.challengerProviderId,
			"request.hysteresis.challengerProviderId",
		);
	return parsed;
}

function dwellDurationMs(value: string): number {
	const match =
		/^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(
			requireString(value, "request.hysteresis.dwellWindow"),
		);
	if (!match?.slice(1).some((part) => part !== undefined))
		throw new TypeError("dwellWindow must be an ISO-8601 duration");
	const duration =
		((Number(match[1] ?? 0) * 24 + Number(match[2] ?? 0)) * 3600 +
			Number(match[3] ?? 0) * 60 +
			Number(match[4] ?? 0)) *
		1000;
	if (!Number.isFinite(duration))
		throw new TypeError("dwellWindow must be a finite duration");
	return duration;
}

function reservationAccount(
	ledgerView: CreditLedgerView,
	reservation: DispatchReservation,
): CreditAccount {
	const account = findLedgerAccount(
		ledgerView,
		reservation.providerId,
		reservation.dimension,
	);
	if (!account)
		throw new TypeError(
			"outstanding reservation has no matching provider account",
		);
	return account;
}

function findReservation(ledgerView: CreditLedgerView, reservationId: string) {
	return (
		(ledgerView.reservations ?? []).find(
			(reservation) => reservation?.reservationId === reservationId,
		) ?? null
	);
}

function reservationFact(
	type: string,
	reservation: DispatchReservation,
	overrides: {
		ledgerSeq?: LedgerSequence;
		reason?: string;
		providerUsageSeq?: number;
	} = {},
): DispatchFact {
	return {
		type,
		data: {
			...clone(reservation),
			ledgerSeq: overrides.ledgerSeq,
			reason: overrides.reason,
			providerUsageSeq: overrides.providerUsageSeq,
		},
	};
}

function consumeReservedFreeHeadroom(
	account: CreditAccount,
	units: number,
	asOf?: string,
) {
	let remaining = units;
	const consumption: ReservedConsumption = {
		freeHeadroom: 0,
		credits: [],
	};
	if (optionalNonNegativeNumber(account.freeHeadroom)) {
		consumption.freeHeadroom = units;
		account.freeHeadroom = subtractAvailable(account.freeHeadroom, units);
	}
	if (!Array.isArray(account.credits) || remaining <= 0) return consumption;
	const ordered = [...account.credits]
		.filter((credit) => grantIsLive(credit, asOf))
		.sort(
			(left, right) =>
				Date.parse(grantExpiry(left) ?? "9999-12-31") -
					Date.parse(grantExpiry(right) ?? "9999-12-31") ||
				compareCodeUnits(left.creditId, right.creditId),
		);
	for (const credit of ordered) {
		if (!optionalNonNegativeNumber(credit?.freeHeadroom)) continue;
		const consumed = Math.min(credit.freeHeadroom, remaining);
		credit.freeHeadroom = subtractAvailable(credit.freeHeadroom, consumed);
		if (consumed > 0) {
			consumption.credits.push({
				creditId: credit.creditId,
				units: consumed,
			});
		}
		remaining = subtractUpper(remaining, consumed);
		if (remaining <= 0) return consumption;
	}
	return consumption;
}

function restoreReservedFreeHeadroom(
	account: CreditAccount,
	consumption: ReservedConsumption | undefined,
) {
	if (!consumption || !isJsonObject(consumption)) return;
	if (optionalNonNegativeNumber(account.freeHeadroom)) {
		account.freeHeadroom = addAvailable(
			account.freeHeadroom,
			consumption.freeHeadroom ?? 0,
		);
	}
	if (!Array.isArray(account.credits) || !Array.isArray(consumption.credits))
		return;
	for (const restoredCredit of consumption.credits) {
		const credit = account.credits.find(
			(candidate) => candidate?.creditId === restoredCredit.creditId,
		);
		if (credit && optionalNonNegativeNumber(credit.freeHeadroom)) {
			credit.freeHeadroom = addAvailable(
				credit.freeHeadroom,
				restoredCredit.units,
			);
		}
	}
}

function failedDecision({ objective, reason, rejectedCandidates = [] }) {
	return {
		ok: false as const,
		schema: DISPATCHER_SCHEMA_VERSION,
		objective,
		reason,
		ranking: [],
		rejectedCandidates,
	};
}

function ledgerBalanceHash(ledgerView: CreditLedgerView) {
	return parseHashRef(
		ledgerView.balanceHash ?? ledgerView.digest ?? stableHash(ledgerView),
	);
}

function parseHashRef(value) {
	if (isJsonString(value) && SHA256_REF.test(value)) return value;
	if (isJsonString(value) && /^[a-f0-9]{64}$/.test(value))
		return `sha256:${value}`;
	return stableHash(value);
}

export function stableHash(value): string {
	return `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;
}

export function canonicalJson(value): string {
	return JSON.stringify(sortKeys(value));
}

function sortKeys(value) {
	if (Array.isArray(value)) return value.map(sortKeys);
	if (!value || !isJsonObject(value)) return value;
	return Object.fromEntries(
		Object.keys(value)
			.sort()
			.map((key) => [key, sortKeys(value[key])]),
	);
}

function requireCategory(category): DispatchCategory {
	if (!DISPATCH_CATEGORIES.has(category)) {
		throw new TypeError(
			"category must be runner, build-machine, or traffic-backend",
		);
	}
	return category;
}

function requireObjective(objective): DispatchObjective {
	if (!OBJECTIVES.has(objective)) {
		throw new TypeError("objective must be min-cost or maximize-credits");
	}
	return objective;
}

function requireString(value, fieldName: string): string {
	if (!isJsonString(value) || value.length === 0) {
		throw new TypeError(`${fieldName} must be a non-empty string`);
	}
	return value;
}

function optionalInstant(value, fieldName: string): string | null {
	if (value === undefined || value === null) return null;
	return requireInstant(value, fieldName);
}

function requireInstant(value, fieldName: string): string {
	const timestamp = requireString(value, fieldName);
	const parsed = Date.parse(timestamp);
	if (Number.isNaN(parsed)) {
		throw new TypeError(`${fieldName} must be a valid ISO-8601 string`);
	}
	return new Date(parsed).toISOString();
}

function requirePositiveNumber(value, fieldName: string): number {
	if (!Number.isFinite(value) || value <= 0) {
		throw new TypeError(`${fieldName} must be greater than 0`);
	}
	return value;
}

function requirePositiveInteger(value, fieldName: string): number {
	if (!Number.isInteger(value) || value <= 0) {
		throw new TypeError(`${fieldName} must be a positive integer`);
	}
	return value;
}

function requireNonNegativeInteger(value, fieldName: string): number {
	if (!Number.isInteger(value) || value < 0)
		throw new TypeError(`${fieldName} must be a non-negative integer`);
	if (!Number.isSafeInteger(value))
		throw new TypeError(`${fieldName} must be a safe integer`);
	return value;
}

const MAX_SAFE_LEDGER_SEQUENCE = BigInt(Number.MAX_SAFE_INTEGER);
const MAX_LEDGER_SEQUENCE = (1n << 64n) - 1n;

function requireLedgerSequence(
	value: LedgerSequence,
	fieldName: string,
): LedgerSequence {
	if (Object(value) !== value) {
		if (isJsonNumber(value)) return requireNonNegativeInteger(value, fieldName);
		if (isJsonString(value) && /^[1-9][0-9]{15,19}$/.test(value)) {
			const sequence = BigInt(value);
			if (
				sequence > MAX_SAFE_LEDGER_SEQUENCE &&
				sequence <= MAX_LEDGER_SEQUENCE
			)
				return value;
		}
	}
	throw new TypeError(
		`${fieldName} must be a non-negative integer within the safe range or a canonical unsigned 64-bit decimal sequence`,
	);
}

function advanceLedgerSequence(seq: LedgerSequence, steps = 1): LedgerSequence {
	const advanced = BigInt(seq) + BigInt(steps);
	if (advanced > MAX_LEDGER_SEQUENCE)
		throw new RangeError("ledger sequence exhausted");
	return advanced <= MAX_SAFE_LEDGER_SEQUENCE
		? Number(advanced)
		: String(advanced);
}

function nonNegativeNumber(value, fieldName: string, fallback: number): number {
	if (value === undefined) return fallback;
	if (!optionalNonNegativeNumber(value)) {
		throw new TypeError(`${fieldName} must be a non-negative number`);
	}
	return value;
}

function optionalNonNegativeNumber(value): boolean {
	return Number.isFinite(value) && value >= 0;
}

function assertObject(value, fieldName: string) {
	if (!value || !isJsonObject(value) || Array.isArray(value)) {
		throw new TypeError(`${fieldName} must be an object`);
	}
}

function roundCost(value: number): number {
	return Number(value.toFixed(12));
}

function clone<T>(value: T): T {
	return JSON.parse(JSON.stringify(value));
}
