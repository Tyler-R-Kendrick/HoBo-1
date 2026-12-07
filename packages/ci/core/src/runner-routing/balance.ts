import {
	type BudgetPolicy,
	type BudgetPolicyEvaluationContext,
	evaluateBudgetPolicy,
} from "@hobo/core";
import { must } from "@hobo/core/total-access";
import { decideQuotedDispatch } from "@hobo/economics-dispatcher";
import type { CiPayerId } from "../provider-account.js";
import type { RunnerBinding, RunnerFinancialModel } from "./models.js";
import {
	type RunnerCommercialState,
	runnerEvidenceCovers,
	runnerQuoteScenario,
	usdToMicrosCeil,
} from "./pricing.js";

export type RunnerProviderState = Readonly<{
	model: RunnerFinancialModel;
	enabled: boolean;

	concurrency?: number;

	activeJobs: number;

	healthy: boolean;
	commercial: RunnerCommercialState;

	publicRepositoriesEnabled?: boolean;

	payer: CiPayerId;

	payerExposureMicros: number;

	payerBudgetMicros?: number;

	servesLabels?: readonly string[];
	prepaid?: PrepaidBalance;
}>;

export type PrepaidBalance = Readonly<{
	creditMicros: number;
	observedAt: string;
}>;

export type RunnerSpending = "budgeted" | "prepaid-only";

export const PREPAID_BALANCE_MAX_AGE_MS = 3 * 60 * 60 * 1000;

export type RunnerDemand = Readonly<{
	id: string;

	minutes: number;
	repository: Readonly<{
		visibility: "public" | "private";
		ownerType: "organization" | "user";
	}>;
	forkPullRequest: boolean;
	needsDocker: boolean;

	machine?: Readonly<{ vcpus?: number; memoryGb?: number }>;

	isolationRequired: boolean;
	queuedOnLabel?: string;
	queueDurationMs?: number;
	attempt?: number;
}>;

export type RunnerBalanceInput = Readonly<{
	members: readonly RunnerProviderState[];
	demand: RunnerDemand;
	policy: BudgetPolicy;

	exposureMicros: number;

	activeWork: number;

	ceilingMicros?: number;
	now: string;

	allowNewProviderAgreements: boolean;
	phase?: "plan" | "admit";
	spending?: RunnerSpending;
}>;

export type RunnerChoice = Readonly<{
	memberId: string;
	provider: string;
	binding: RunnerBinding;
	runsOn: string;

	incrementalBilledMicros: number;

	usesAllowance: boolean;
	quoteHash: string;
}>;

export const RUNNER_REFUSAL_CODES = {
	"fleet.disabled": {
		meaning: "The provider is not enabled in policy",
		retry: "No: enable the provider",
	},
	"fleet.unhealthy": {
		meaning: "The provider's host is critically short of a resource",
		retry: "Yes, when the host recovers",
	},
	"fleet.label-bound": {
		meaning:
			"The job is already queued on a label this provider does not serve",
		retry: "No: the label is fixed once queued",
	},
	"fleet.visibility": {
		meaning:
			"The provider does not serve this repository's visibility, or public repositories are not turned on there",
		retry: "No: a fact about the provider",
	},
	"fleet.organization-only": {
		meaning: "The provider serves organization-owned repositories only",
		retry: "No: a fact about the provider",
	},
	"fleet.docker": {
		meaning: "The job needs Docker and the provider has none",
		retry: "No: a fact about the provider",
	},
	"fleet.fork": {
		meaning: "The provider does not run jobs from forks",
		retry: "No: a fact about the provider",
	},
	"fleet.isolation": {
		meaning: "The job needs its own machine and this provider is shared",
		retry: "No: a fact about the provider",
	},
	"fleet.machine": {
		meaning:
			"The job needs more CPU or memory than this provider's machine class has",
		retry: "No: a fact about the machine class",
	},
	"fleet.evidence": {
		meaning: "The price observation must cover the complete job reservation",
		retry: "Yes, after a fresh price observation",
	},
	"fleet.runtime": {
		meaning:
			"The job's reserved minutes exceed the longest the provider lets one machine run",
		retry: "No: a fact about the provider",
	},
	"fleet.capacity": {
		meaning: "Every slot is in use",
		retry: "Yes, when a slot frees",
	},
	"fleet.agreement.new-denied": {
		meaning: "Placing the job would open a new paid plan",
		retry: "No: open the plan, or allow it",
	},
	"fleet.payer-budget": {
		meaning:
			"The job would exceed the operator's ceiling for that provider account",
		retry: "No: raise the ceiling or wait for the period",
	},
	"fleet.account-budget": {
		meaning: "The job would exceed the account's ceiling",
		retry: "No: raise the ceiling or wait for the period",
	},
	"fleet.postpaid": {
		meaning:
			"The job would be billed after the fact: neither included minutes nor prepaid credit cover it",
		retry: "Yes, when included minutes renew or prepaid credit is added",
	},
	"fleet.prepaid-unverified": {
		meaning:
			"The provider's remaining included minutes or prepaid credit is unknown or stale",
		retry: "Yes, once a current balance is read",
	},
} as const;

export type RunnerRefusalCode = keyof typeof RUNNER_REFUSAL_CODES;

export type RunnerRefusal = Readonly<{
	memberId: string;
	code: string;
	reason: string;
}>;

export type RunnerBalance = Readonly<{
	selected: RunnerChoice | undefined;

	ranking: readonly RunnerChoice[];
	refusals: readonly RunnerRefusal[];
}>;

function ceilingOf(member: RunnerProviderState): number | undefined {
	const authored = member.concurrency;
	const provider = member.model.concurrency;
	if (authored === undefined) return provider;
	if (provider === undefined) return authored;
	return Math.min(authored, provider);
}

function ineligible(
	member: RunnerProviderState,
	input: RunnerBalanceInput,
): Omit<RunnerRefusal, "memberId"> | undefined {
	const { model } = member;
	const { demand } = input;
	const refuse = (code: RunnerRefusalCode, reason: string) => ({
		code,
		reason,
	});
	if (!member.enabled)
		return refuse("fleet.disabled", "member is not enabled in policy");
	if (!member.healthy)
		return refuse("fleet.unhealthy", "member's circuit breaker is open");
	if (
		demand.queuedOnLabel !== undefined &&
		demand.queuedOnLabel !== model.runsOn &&
		member.servesLabels?.includes(demand.queuedOnLabel) !== true
	)
		return refuse(
			"fleet.label-bound",
			`job is already queued on ${demand.queuedOnLabel}; this member serves ${model.runsOn}`,
		);
	const { eligibility } = model;
	if (demand.repository.visibility === "public") {
		if (eligibility.publicRepositories === "no")
			return refuse(
				"fleet.visibility",
				"provider does not serve public repositories",
			);
		if (
			eligibility.publicRepositories === "opt-in" &&
			member.publicRepositoriesEnabled !== true
		)
			return refuse(
				"fleet.visibility",
				"public repositories are off at this provider until the owner turns them on",
			);
	} else if (!eligibility.privateRepositories)
		return refuse(
			"fleet.visibility",
			"this machine class serves public repositories only",
		);
	if (
		eligibility.organizationOnly &&
		demand.repository.ownerType !== "organization"
	)
		return refuse(
			"fleet.organization-only",
			"provider serves organization-owned repositories only",
		);
	if (demand.needsDocker && !eligibility.docker)
		return refuse("fleet.docker", "member has no Docker daemon");
	if (demand.forkPullRequest && !eligibility.forkPullRequests)
		return refuse("fleet.fork", "member does not run jobs from forks");
	if (demand.isolationRequired && !eligibility.isolated)
		return refuse(
			"fleet.isolation",
			"job requires a machine nothing else shares; this member is shared",
		);
	const { machine } = model;
	const needs = demand.machine;
	if (needs?.vcpus !== undefined && needs.vcpus > machine.vcpus)
		return refuse(
			"fleet.machine",
			`job needs ${needs.vcpus} vCPU; this machine class has ${machine.vcpus}`,
		);
	if (needs?.memoryGb !== undefined && needs.memoryGb > machine.memoryGb)
		return refuse(
			"fleet.machine",
			`job needs ${needs.memoryGb} GB; this machine class has ${machine.memoryGb}`,
		);
	const longest = model.capabilities?.maxRuntimeMinutes;
	if (longest !== undefined && demand.minutes > longest)
		return refuse(
			"fleet.runtime",
			`job reserves ${demand.minutes} minutes; one machine runs at most ${longest}`,
		);
	if (!runnerEvidenceCovers(model, input.now, demand.minutes))
		return refuse(
			"fleet.evidence",
			"price observation does not cover the complete job reservation",
		);
	const ceiling = ceilingOf(member);
	if (ceiling !== undefined && member.activeJobs >= ceiling)
		return refuse("fleet.capacity", `all ${ceiling} slots are in use`);
	if (
		model.monthlyFeeUsd !== undefined &&
		!member.commercial.subscribed &&
		!input.allowNewProviderAgreements
	)
		return refuse(
			"fleet.agreement.new-denied",
			"placing this job would open a new paid provider account",
		);
	return undefined;
}

function prepaidRefusal(
	member: RunnerProviderState,
	micros: number,
	nowMs: number,
): RunnerRefusalCode | undefined {
	if (
		member.model.monthlyFreeMinutes !== undefined &&
		member.commercial.allowanceRemainingMinutes === undefined
	)
		return "fleet.prepaid-unverified";
	if (micros === 0) return undefined;
	const { prepaid } = member;
	if (prepaid === undefined) return "fleet.postpaid";
	const observedAtMs = Date.parse(prepaid.observedAt);
	if (
		!Number.isFinite(observedAtMs) ||
		observedAtMs > nowMs ||
		nowMs - observedAtMs > PREPAID_BALANCE_MAX_AGE_MS ||
		!Number.isSafeInteger(prepaid.creditMicros) ||
		prepaid.creditMicros < 0
	)
		return "fleet.prepaid-unverified";
	return prepaid.creditMicros >= micros ? undefined : "fleet.postpaid";
}

function loadOf(member: RunnerProviderState): number {
	const ceiling = ceilingOf(member);
	return ceiling === undefined || ceiling === 0
		? member.activeJobs
		: member.activeJobs / ceiling;
}

function policyContext(
	member: RunnerProviderState,
	input: RunnerBalanceInput,
	costBoundMicros: number,
	payerExposure: ReadonlyMap<string, number>,
): BudgetPolicyEvaluationContext {
	const { demand, policy } = input;
	return {
		workload: "ci",
		tenantId: policy.tenantId,
		budgetId: policy.budgetId,
		periodId: policy.periodId,
		policyRevision: policy.revision,
		nowMs: Date.parse(input.now),
		costBoundMicros,
		exposureMicros: input.exposureMicros,

		boundKind: "conservative",
		phase: input.phase ?? "plan",
		measurements: [
			{ key: "work.cost", unit: "USD.micros", value: costBoundMicros },
			{ key: "work.duration", unit: "ms", value: demand.minutes * 60_000 },
			{ key: "work.concurrent", unit: "count", value: input.activeWork + 1 },
			...[...payerExposure].map(([target, value]) => ({
				key: "provider.cost",
				unit: "USD.micros",
				target,
				value: value + (target === member.payer ? costBoundMicros : 0),
			})),
			...(demand.attempt === undefined
				? []
				: [{ key: "ci.attempts", unit: "count", value: demand.attempt }]),
			...(demand.queueDurationMs === undefined
				? []
				: [
						{
							key: "ci.queue.duration",
							unit: "ms",
							value: demand.queueDurationMs,
						},
					]),
		],
	};
}

export function balanceRunnerProviders(
	input: RunnerBalanceInput,
): RunnerBalance {
	if (!Number.isFinite(Date.parse(input.now)))
		throw new TypeError("runner routing requires an authoritative time");
	const ids = input.members.map((member) => member.model.id);
	if (new Set(ids).size !== ids.length)
		throw new TypeError("runner provider ids must be unique");

	const refusals: RunnerRefusal[] = [];
	const eligible: RunnerProviderState[] = [];
	for (const member of input.members) {
		const refusal = ineligible(member, input);
		if (refusal) refusals.push({ memberId: member.model.id, ...refusal });
		else eligible.push(member);
	}

	const payerExposure = new Map<string, number>();
	for (const member of input.members)
		payerExposure.set(
			member.payer,
			Math.max(
				payerExposure.get(member.payer) ?? 0,
				member.payerExposureMicros,
			),
		);
	if (eligible.length === 0)
		return { selected: undefined, ranking: [], refusals };
	const decision = decideQuotedDispatch({
		dispatchId: input.demand.id,
		category: "runner",
		candidates: eligible.map((member) => ({
			providerId: member.model.id,
			scenario: runnerQuoteScenario({
				model: member.model,
				state: member.commercial,
				tenantId: input.policy.tenantId,
				minutes: input.demand.minutes,
				at: input.now,
			}),
		})),
	});
	for (const rejected of decision.rejectedCandidates)
		refusals.push({
			memberId: rejected.providerId,
			code: `pricing.${rejected.code}`,
			reason: rejected.reason,
		});
	const ranking: RunnerChoice[] = [];
	const quotes = new Map(
		decision.ranking.map((entry) => [entry.providerId, entry]),
	);

	for (const member of eligible) {
		const entry = quotes.get(member.model.id);
		if (!entry) continue;
		const micros = usdToMicrosCeil(entry.incrementalBilled.decimal);
		if (micros === undefined) {
			refusals.push({
				memberId: member.model.id,
				code: "pricing.INVALID_AMOUNT",
				reason: "quote is not a nonnegative bounded amount",
			});
			continue;
		}
		const prepaid =
			input.spending === "prepaid-only"
				? prepaidRefusal(member, micros, Date.parse(input.now))
				: undefined;
		if (prepaid) {
			refusals.push({
				memberId: member.model.id,
				code: prepaid,
				reason: "provider cannot prove sufficient prepaid balance",
			});
			continue;
		}
		const payerSpent = payerExposure.get(member.payer) ?? 0;

		if (
			member.payerBudgetMicros !== undefined &&
			payerSpent + micros > member.payerBudgetMicros
		) {
			refusals.push({
				memberId: member.model.id,
				code: "fleet.payer-budget" satisfies RunnerRefusalCode,
				reason: "job would exceed the operator's ceiling for this payer",
			});
			continue;
		}
		if (
			input.ceilingMicros !== undefined &&
			input.exposureMicros + micros > input.ceilingMicros
		) {
			refusals.push({
				memberId: member.model.id,
				code: "fleet.account-budget" satisfies RunnerRefusalCode,
				reason: "job would exceed the account's ceiling",
			});
			continue;
		}
		const verdict = evaluateBudgetPolicy(
			input.policy,
			policyContext(member, input, micros, payerExposure),
		);
		if (!verdict.ok) {
			refusals.push({
				memberId: member.model.id,
				code: verdict.code,
				reason: verdict.reason,
			});
			continue;
		}
		ranking.push({
			memberId: member.model.id,
			provider: member.model.provider,
			binding: member.model.binding,
			runsOn: member.model.runsOn,
			incrementalBilledMicros: micros,
			usesAllowance: entry.quote.consumption.some(
				(consumed) => consumed.kind === "allowance",
			),
			quoteHash: entry.quote.quoteHash,
		});
	}

	ranking.sort((left, right) => {
		if (
			input.policy.objective === "maximize-credits" &&
			left.usesAllowance !== right.usesAllowance
		)
			return left.usesAllowance ? -1 : 1;
		if (left.incrementalBilledMicros !== right.incrementalBilledMicros)
			return left.incrementalBilledMicros - right.incrementalBilledMicros;
		const allowance = Number(right.usesAllowance) - Number(left.usesAllowance);
		if (allowance !== 0) return allowance;
		if (input.spending === "prepaid-only") {
			const leftMember = must(
				input.members.find((member) => member.model.id === left.memberId),
				"ranked runner",
			);
			const rightMember = must(
				input.members.find((member) => member.model.id === right.memberId),
				"ranked runner",
			);
			return loadOf(leftMember) - loadOf(rightMember);
		}
		return 0;
	});

	return { selected: ranking[0], ranking, refusals };
}
