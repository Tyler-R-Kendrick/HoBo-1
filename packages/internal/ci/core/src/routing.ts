import { evaluateBudgetPolicy } from "@hobo/core";
import { validFinancialTime } from "@hobo/economics-broker";
import {
	createDispatcherRegistry,
	decideDispatch,
} from "@hobo/economics-dispatcher";
import type {
	Account,
	CiRoutingRefusal as CiRoutingRefusalWire,
	Lease,
	Offer,
	SandboxAllowance,
} from "./_generated/ci_pb.js";
import { allocationQuote } from "./decimal-allocation.js";
import {
	ciBudgetIdentity,
	ciBudgetLeaseScope,
	ciBudgetPolicy,
	ciRoutingObjective,
} from "./policy.js";
import {
	ciPayerId,
	hasCiPayer,
	hasUniqueCiOfferPayers,
} from "./provider-account.js";
import type { CiProviderRegistry } from "./provider-contract.js";
import { ciRouteFromDecision } from "./route-decision.js";
import { sandboxReservationQuote } from "./sandbox-pricing.js";
import {
	ciUsageAtOrBefore,
	ciUsageCeilingMs,
	compareCiUsageInstants,
} from "./usage-time.js";

export const ACTIVE_STATES = new Set([
	"reserved",
	"dispatching",
	"dispatched",
	"claiming",
	"running",
	"uncertain",
]);

export interface CiRoutingCandidateCost {
	paidMicros: number;
	freeMinutes: number;
	sandboxReservedAllowance?: SandboxAllowance | undefined;
}
export type CiRoutingRefusal = Pick<
	CiRoutingRefusalWire,
	"code" | "reason" | "offerId"
>;
export interface CiRoutingOptions {
	providers: CiProviderRegistry;
	/** A plan requiring a native bound is never execution authorization. */
	phase?: "plan" | "admit";
	attempt?: number;
	queueDurationMs?: number;
	onRefusal?: (refusal: CiRoutingRefusal) => void;
}

export function compareCiRoutingCandidates(
	left: CiRoutingCandidateCost,
	right: CiRoutingCandidateCost,
	strategy = "min-cost",
): number {
	const objective = ciRoutingObjective(strategy);
	function consumesFree(candidate: CiRoutingCandidateCost): boolean {
		const allowance = candidate.sandboxReservedAllowance;
		return (
			candidate.freeMinutes > 0 ||
			(allowance !== undefined &&
				[
					allowance.cpuVcpuMs,
					allowance.memoryMbMs,
					allowance.egressBytes,
					allowance.creations,
					allowance.proxyBytes,
					allowance.proxySessions,
					allowance.proxyControlCalls,
				].some((value) => value > 0))
		);
	}
	const freeDifference =
		Number(consumesFree(right)) - Number(consumesFree(left));
	if (objective === "maximize-credits" && freeDifference !== 0)
		return freeDifference;
	if (left.paidMicros !== right.paidMicros)
		return left.paidMicros - right.paidMicros;
	return freeDifference;
}

export function shouldCountLocalUsage(
	lease: Lease,
	observedAt: string,
): boolean {
	const order = compareCiUsageInstants(
		lease.usageCompletedAt || lease.settledAt,
		observedAt,
	);
	return order === undefined || order >= 0;
}

export function route(
	account: Account,
	leases: readonly Lease[],
	now: string,
	options: CiRoutingOptions = { providers: new Map() },
) {
	const refuse = (code: string, reason: string, offerId = "") => {
		options.onRefusal?.({ code, reason, offerId });
	};
	if (!validFinancialTime(now)) {
		refuse(
			"budget.invalid-time",
			"CI routing requires an authoritative current time",
		);
		return undefined;
	}
	let common: ReturnType<typeof ciBudgetPolicy>;
	try {
		common = ciBudgetPolicy(account);
		ciBudgetIdentity(account, now);
		if (common && !common.workloads.includes("ci"))
			throw new Error("budget policy does not cover CI");
		ciRoutingObjective(account.routingStrategy);
		if (
			common &&
			account.routingStrategy &&
			ciRoutingObjective(account.routingStrategy) !== common.objective
		)
			throw new Error("CI routing objective disagrees with budget policy");
	} catch (error) {
		refuse(
			"budget.invalid-policy",
			error instanceof Error ? error.message : "invalid CI budget policy",
		);
		return undefined;
	}
	const strategy =
		common?.objective ?? ciRoutingObjective(account.routingStrategy);
	if (
		account.usageObservedAt &&
		!ciUsageAtOrBefore(account.usageObservedAt, now)
	)
		return undefined;
	if (!hasUniqueCiOfferPayers(account.offers)) {
		refuse(
			"budget.invalid-payer-inventory",
			"CI offers require a unique provider and native account per payer",
		);
		return undefined;
	}
	const financialScope = ciBudgetLeaseScope(account.id, common);
	const active = leases.filter(
		(lease) => financialScope(lease) && ACTIVE_STATES.has(lease.state),
	);
	const settled = leases.filter(
		(lease) => financialScope(lease) && lease.state === "completed",
	);
	if ([...active, ...settled].some((lease) => !hasCiPayer(lease))) {
		refuse(
			"budget.payer-unidentified",
			"charged CI leases require a pinned provider and native account",
		);
		return undefined;
	}
	const minutes = account.maxRuntimeMinutes + account.startupMinutes;
	const held = active.reduce((sum, lease) => sum + lease.reservedPaidMicros, 0);
	const spent =
		account.spentMicros +
		settled
			.filter(
				(lease) =>
					!account.usageObservedAt ||
					shouldCountLocalUsage(lease, account.usageObservedAt),
			)
			.reduce((sum, lease) => sum + lease.paidMicros, 0);
	const providerAccounting = account.offers.map((offer) => {
		const same = (lease: Lease) =>
			lease.provider === offer.provider &&
			lease.providerAccountId === offer.providerAccountId;
		const reserved = leases.filter(
			(lease) => same(lease) && ACTIVE_STATES.has(lease.state),
		);
		const used = leases.filter(
			(lease) => same(lease) && lease.state === "completed",
		);
		const providerSpent =
			offer.spentMicros +
			used
				.filter((lease) => shouldCountLocalUsage(lease, offer.observedAt))
				.reduce((sum, lease) => sum + lease.paidMicros, 0) +
			reserved.reduce((sum, lease) => sum + lease.reservedPaidMicros, 0);
		return { offer, reserved, used, providerSpent };
	});
	const providerExposures = new Map(
		providerAccounting.map(({ offer, providerSpent }) => [
			ciPayerId(offer),
			providerSpent,
		]),
	);
	const candidates = providerAccounting.flatMap(
		({ offer, reserved, used, providerSpent }) => {
			const provider = options.providers.get(offer.provider);
			if (!provider) return [];
			try {
				provider.validateOffer(offer);
			} catch {
				return [];
			}
			if (
				!options.providers.has(offer.provider) ||
				!offer.backend ||
				!offer.enabled ||
				!offer.bridgeAcknowledged ||
				!ciUsageAtOrBefore(offer.observedAt, now) ||
				!ciUsageAtOrBefore(now, offer.validUntil, minutes * 60000)
			)
				return [];
			if (reserved.length >= offer.concurrency) return [];
			let free = 0;
			let reservedFree = 0;
			let paid: number;
			let sandboxReservedAllowance: SandboxAllowance | undefined;
			if (offer.backend === "sandbox") {
				if (
					!offer.sandboxPricing ||
					offer.freeMinutes !== 0 ||
					(offer.sandboxPricing.proxyVmRequired &&
						offer.priceMicrosPerMinute !== 0)
				)
					return [];
				if (
					offer.sandboxAllowance &&
					(reserved.some((lease) => !lease.sandboxReservedAllowance) ||
						used.some(
							(lease) =>
								shouldCountLocalUsage(lease, offer.observedAt) &&
								!lease.sandboxUsedAllowance,
						))
				)
					return [];
				const extraMs = offer.sandboxPricing.proxyVmRequired
					? offer.sandboxPricing.proxyVmExtraMs
					: 0;
				if (
					!ciUsageAtOrBefore(now, offer.validUntil, minutes * 60000 + extraMs)
				)
					return [];
				try {
					const quote = sandboxReservationQuote(
						offer.sandboxPricing,
						minutes,
						offer.priceMicrosPerMinute,
						offer.sandboxAllowance,
						[
							...reserved.flatMap((lease) =>
								lease.sandboxReservedAllowance
									? [lease.sandboxReservedAllowance]
									: [],
							),
							...used
								.filter((lease) =>
									shouldCountLocalUsage(lease, offer.observedAt),
								)
								.flatMap((lease) =>
									lease.sandboxUsedAllowance
										? [lease.sandboxUsedAllowance]
										: [],
								),
						],
					);
					paid = quote.paidMicros;
					sandboxReservedAllowance = quote.reservedAllowance;
				} catch {
					return [];
				}
			} else {
				const usedFree = used
					.filter((lease) => shouldCountLocalUsage(lease, offer.observedAt))
					.map((lease) => lease.billedFreeMinutes);
				try {
					({ free, reservedFree, paid } = allocationQuote(
						offer.freeMinutes,
						[
							...usedFree,
							...reserved.map((lease) => lease.reservedFreeMinutes),
						],
						minutes,
						offer.priceMicrosPerMinute,
					));
				} catch {
					return [];
				}
			}
			if (
				spent + held + paid > account.budgetMicros ||
				providerSpent + paid > offer.budgetMicros
			)
				return [];
			if (common) {
				const durationMs =
					minutes * 60000 +
					(offer.sandboxPricing?.proxyVmRequired
						? offer.sandboxPricing.proxyVmExtraMs
						: 0);
				if (
					common.periodKind === "fixed-window" &&
					(common.periodEndsAtMs === undefined ||
						ciUsageCeilingMs(now) + durationMs > common.periodEndsAtMs)
				) {
					refuse(
						"budget.period-uncovered",
						"CI host duration extends beyond the funded period",
						offer.id,
					);
					return [];
				}
				const measurements = [
					{ key: "work.cost", unit: "USD.micros", value: paid },
					{ key: "work.duration", unit: "ms", value: durationMs },
					{ key: "work.concurrent", unit: "count", value: active.length + 1 },
					...[...providerExposures].map(([target, value]) => ({
						key: "provider.cost",
						unit: "USD.micros",
						target,
						value: value + (target === ciPayerId(offer) ? paid : 0),
					})),
					...(options.attempt !== undefined
						? [{ key: "ci.attempts", unit: "count", value: options.attempt }]
						: []),
					...(options.queueDurationMs !== undefined
						? [
								{
									key: "ci.queue.duration",
									unit: "ms",
									value: options.queueDurationMs,
								},
							]
						: []),
				];
				const verdict = evaluateBudgetPolicy(common, {
					workload: "ci",
					tenantId: common.tenantId,
					budgetId: common.budgetId,
					periodId: common.periodId,
					policyRevision: String(common.revision),
					nowMs: Date.parse(now),
					costBoundMicros: paid,
					exposureMicros: spent + held,
					boundKind: "conservative",
					phase: options.phase ?? "admit",
					measurements,
				});
				if (!verdict.ok) {
					refuse(verdict.code, verdict.reason, offer.id);
					return [];
				}
			}
			return [{ offer, free, reservedFree, paid, sandboxReservedAllowance }];
		},
	);
	const cost = (
		candidate: (typeof candidates)[number],
	): CiRoutingCandidateCost => ({
		paidMicros: candidate.paid,
		freeMinutes: candidate.reservedFree,
		sandboxReservedAllowance: candidate.sandboxReservedAllowance,
	});
	const prioritized = candidates.sort((left, right) =>
		compareCiRoutingCandidates(cost(left), cost(right), strategy),
	);
	const best = prioritized[0];
	if (!best) return undefined;
	const eligible = prioritized.filter(
		(candidate) =>
			compareCiRoutingCandidates(cost(candidate), cost(best), strategy) === 0,
	);
	const decision = decideDispatch({
		objective: strategy,
		category: "runner",
		dispatchId: "ci-route",
		units: minutes,
		registry: createDispatcherRegistry(
			eligible.map((candidate) => ({
				providerId: candidate.offer.id,
				category: "runner",
			})),
		),
		ledgerView: {
			view: "CreditLedgerView",
			seq: 0,
			accounts: eligible.map((candidate) => ({
				providerId: candidate.offer.id,
				dimension: "runner.minutes",
				freeHeadroom: candidate.free,

				listUnitCost:
					candidate.offer.backend === "sandbox"
						? candidate.paid / minutes
						: candidate.offer.priceMicrosPerMinute,
			})),
		},
	});
	return ciRouteFromDecision(
		decision,
		eligible,
		minutes,
		common?.enforcement === "strict",
	);
}

export function providerOffer(
	account: Account,
	lease: Lease,
	providers: CiProviderRegistry,
): Offer {
	const offer = account.offers.find(
		(candidate) =>
			candidate.id === lease.offerId &&
			providers.has(lease.provider) &&
			hasCiPayer(lease) &&
			candidate.provider === lease.provider &&
			candidate.providerAccountId === lease.providerAccountId,
	);
	if (!offer) throw new Error("lease offer missing from configuration");
	return offer;
}
