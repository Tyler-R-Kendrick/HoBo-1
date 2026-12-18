import { create } from "@bufbuild/protobuf";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import * as fc from "fast-check";
import { runnerOfferCatalog as oracleCatalog } from "../../../providers/ci/runner-catalog/src/runner-financial-catalog.js";
import {
	AccountSchema,
	LeaseSchema,
	OfferSchema,
} from "../src/_generated/ci_pb.js";
import {
	balanceRunnerProviders,
	runnerAccountExposure,
	runnerBudgetPolicy,
	runnerProvidersFromAccount,
} from "../src/runner-routing/index.js";

const now = Date.UTC(2026, 10, 9, 12);
const stamp = (time: number) => new Date(time).toISOString();
const term = fc.record({
	rate: fc.integer({ min: 1, max: 10 }),
	credits: fc.integer({ min: 0, max: 3 }),
	validThrough: fc.constantFrom(-1, 0, 1),
	observedOffset: fc.constantFrom(-1, 0, 1),
	enabled: fc.boolean(),
	acknowledged: fc.boolean(),
	headroom: fc.integer({ min: 0, max: 48 }),
});
const history = fc.record({
	arc: term,
	github: term,
	minutes: fc.integer({ min: 1, max: 5 }),
	cap: fc.integer({ min: 0, max: 48 }),
	objective: fc.constantFrom("min-cost", "maximize-credits"),
	reverse: fc.boolean(),
	queued: fc.constantFrom("any", "arc", "github"),
	queueMs: fc.integer({ min: 0, max: 2 }),
	fundedThrough: fc.constantFrom(-1, 0, 1),
	githubCeiling: fc.integer({ min: 0, max: 49 }),
	accountCeiling: fc.integer({ min: 0, max: 49 }),
	attempt: fc.integer({ min: 1, max: 3 }),
	optedIn: fc.boolean(),
	unknownLease: fc.constantFrom("none", "completed", "cancelled", "running"),
});
type Plan = typeof history extends fc.Arbitrary<infer H> ? H : never;
const funded: Plan["arc"] = {
	rate: 4,
	credits: 0,
	validThrough: 0,
	observedOffset: 0,
	enabled: true,
	acknowledged: true,
	headroom: 8,
};
const witness: Plan = {
	arc: funded,
	github: { ...funded, rate: 1 },
	minutes: 2,
	cap: 8,
	objective: "min-cost",
	reverse: false,
	queued: "any",
	queueMs: 1,
	fundedThrough: 0,
	githubCeiling: 49,
	accountCeiling: 49,
	attempt: 2,
	optedIn: false,
	unknownLease: "none",
};
const ids = ["arc", "github"] as const;
const law = "fleet-placement";
const hasUnknownLiability = (plan: Plan) =>
	plan.unknownLease === "running" || plan.unknownLease === "completed";

oracleProperty({
	id: law,
	work: { ratio: 1.05 },
	owns: [
		"src/runner-routing/balance.ts#balanceRunnerProviders",
		"src/runner-routing/offers.ts#runnerProvidersFromAccount",
	],
	law: {
		statement:
			"For every measured pair of connected ARC and GitHub offers, the planner returns exactly the eligible, funded runners, ranked by the account objective.",
		authority:
			"packages/internal/ci/README.md, allocation routing; docs/design/ci-fleet-balancing.md, Balancing",
		limits:
			"Established plans with positive integer rates and bounded host minutes, distinct payers, spare slots and a private organization repository.",
	},
	histories: {
		arbitrary: history,
		runs: 35,
		fixedSeeds: [9044],
		states: [
			"cheaper GitHub",
			"partial credit wins",
			"no eligible offer",
			"authored tie",
			"bound ARC",
			"GitHub over cap",
		],
		constructed: [
			{
				name: "available ARC costs more",
				enters: ["cheaper GitHub"],
				build: () => witness,
			},
			{
				name: "partial ARC credit",
				enters: ["partial credit wins"],
				build: (): Plan => ({
					...witness,
					objective: "maximize-credits",
					arc: { ...funded, credits: 1 },
				}),
			},
			{
				name: "quotes valid for different lengths",
				enters: ["cheaper GitHub"],
				build: (): Plan => ({
					...witness,
					github: { ...funded, rate: 1, validThrough: 1 },
				}),
			},
			{
				name: "completed lease without payer",
				enters: ["no eligible offer"],
				build: (): Plan => ({ ...witness, unknownLease: "completed" }),
			},
			{
				name: "cancelled lease without payer",
				enters: ["cheaper GitHub"],
				build: (): Plan => ({ ...witness, unknownLease: "cancelled" }),
			},
			{
				name: "reverse authored offer order",
				enters: ["authored tie"],
				build: (): Plan => ({ ...witness, reverse: true, github: funded }),
			},
			{
				name: "already queued for ARC",
				enters: ["bound ARC"],
				build: (): Plan => ({ ...witness, queued: "arc" }),
			},
			{
				name: "cheapest exceeds payer ceiling",
				enters: ["GitHub over cap"],
				build: (): Plan => ({ ...witness, githubCeiling: 1 }),
			},
			{
				name: "account ceiling falls below the cheapest quote",
				enters: ["no eligible offer"],
				build: (): Plan => ({ ...witness, accountCeiling: 1 }),
			},
			{
				name: "last funded attempt exceeds its count limit",
				enters: ["no eligible offer"],
				build: (): Plan => ({ ...witness, attempt: 3 }),
			},
			{
				name: "job outlasts budget period by a millisecond",
				enters: ["no eligible offer"],
				build: (): Plan => ({ ...witness, fundedThrough: -1 }),
			},
			{
				name: "one missing acknowledgement and one short quote",
				enters: ["no eligible offer"],
				build: (): Plan => ({
					...witness,
					arc: { ...funded, acknowledged: false },
					github: { ...funded, validThrough: -1 },
				}),
			},
		],
	},
	model(plan) {
		if (hasUnknownLiability(plan) || plan.fundedThrough < 0) return [];
		const inOrder = plan.reverse ? [...ids].reverse() : ids;
		const invoices = inOrder.flatMap((id) => {
			const offer = plan[id];
			const used = Math.min(offer.credits, plan.minutes);
			const charge = (plan.minutes - used) * offer.rate;
			if (
				(plan.queued !== "any" && plan.queued !== id) ||
				plan.queueMs > 1 ||
				plan.attempt > 2 ||
				(id === "github" && charge > plan.githubCeiling) ||
				!offer.enabled ||
				!offer.acknowledged ||
				offer.validThrough < 0 ||
				offer.observedOffset > 0 ||
				charge > Math.min(plan.cap, offer.headroom, plan.accountCeiling)
			)
				return [];
			return [{ id, charge, usesAllowance: used > 0 }];
		});
		return invoices.sort((a, b) => {
			const credits = Number(b.usesAllowance) - Number(a.usesAllowance);
			const price = a.charge - b.charge;
			return plan.objective === "min-cost"
				? price || credits
				: credits || price;
		});
	},
	driver(plan, observe) {
		const inOrder = plan.reverse ? [...ids].reverse() : ids;
		const account = create(AccountSchema, {
			id: "a",
			routingStrategy: plan.objective,
			budgetMicros: plan.cap,
			offers: inOrder.map((id) => {
				const offer = plan[id];
				return create(OfferSchema, {
					id,
					provider: id === "arc" ? "kubernetes" : "github",
					providerAccountId: id,
					backend: "gh-actions",
					runsOn: id === "arc" ? "hobo-arc" : "ubuntu-24.04",
					concurrency: 1,
					enabled: offer.enabled,
					bridgeAcknowledged: offer.acknowledged,
					validUntil: stamp(now + plan.minutes * 60_000 + offer.validThrough),
					observedAt: stamp(now + offer.observedOffset),
					sourceUrl: "https://example.test/terms",
					priceMicrosPerMinute: offer.rate,
					freeMinutes: offer.credits,
					budgetMicros: offer.headroom,
				});
			}),
		});
		try {
			const leases =
				plan.unknownLease === "none"
					? []
					: [
							create(LeaseSchema, {
								accountId: account.id,
								state: plan.unknownLease,
							}),
						];
			const members = runnerProvidersFromAccount(account, leases, {
				catalog: oracleCatalog,
				poolLabel: "hobo",
				publicRepositoryOfferIds: plan.optedIn
					? new Set(["github"])
					: new Set(),
			});
			observe(
				"account terms",
				members.map((member) => [
					member.model.id,
					member.commercial.subscribed,
					member.publicRepositoriesEnabled,
				]),
			);
			const binding =
				plan.queued === "any"
					? undefined
					: {
							queuedOnLabel:
								plan.queued === "arc" ? "hobo-arc" : "ubuntu-24.04",
						};
			const decision = balanceRunnerProviders({
				now: stamp(now),
				policy: {
					...runnerBudgetPolicy(account),
					periodKind: "fixed-window",
					periodStartsAtMs: now - 1,
					periodEndsAtMs: now + plan.minutes * 60000 + plan.fundedThrough,
					constraints: [
						{
							key: "ci.attempts",
							unit: "count",
							workload: "ci",
							target: "",
							maximum: 2,
						},
						{
							key: "ci.queue.duration",
							target: "",
							unit: "ms",
							workload: "ci",
							maximum: 1,
						},
						{
							key: "provider.cost",
							unit: "USD.micros",
							workload: "ci",
							maximum: plan.githubCeiling,
							target: "github:github",
						},
					],
				},
				members,
				ceilingMicros: plan.accountCeiling,
				exposureMicros: 0,
				activeWork: 0,
				allowNewProviderAgreements: false,
				demand: {
					id: "ci",
					queueDurationMs: plan.queueMs,
					attempt: plan.attempt,
					...binding,
					minutes: plan.minutes,
					repository: { ownerType: "organization", visibility: "private" },
					needsDocker: false,
					isolationRequired: false,
					forkPullRequest: false,
				},
			});
			observe(
				"ranking",
				decision.ranking.map((choice) => ({
					id: choice.memberId,
					charge: choice.incrementalBilledMicros,
					usesAllowance: choice.usesAllowance,
				})),
			);
			observe(
				"refusals",
				decision.refusals
					.map((refusal) => ({
						id: refusal.memberId,
						explained:
							/^(budget|pricing|fleet)\./.test(refusal.code) &&
							Boolean(refusal.reason),
					}))
					.sort((a, b) => a.id.localeCompare(b.id)),
			);
			observe("winner", decision.selected?.memberId ?? null);
		} catch (error) {
			observe("error", String(error));
		}
	},
	reached(plan, _, expected) {
		const states: string[] = [];
		if (plan.queued === "arc" && expected[0]?.id === "arc")
			states.push("bound ARC");
		if (
			expected[0]?.id === "arc" &&
			plan.githubCeiling <
				Math.max(0, plan.minutes - plan.github.credits) * plan.github.rate
		)
			states.push("GitHub over cap");
		if (
			expected[0]?.id === "github" &&
			expected[1]?.charge === expected[0].charge &&
			plan.reverse
		)
			states.push("authored tie");
		if (expected.length === 0) states.push("no eligible offer");
		if (
			expected[1] !== undefined &&
			expected[0]?.id === "github" &&
			expected[0].charge < expected[1].charge
		)
			states.push("cheaper GitHub");
		if (
			plan.objective === "maximize-credits" &&
			expected[0]?.usesAllowance &&
			expected[0].charge > 0
		)
			states.push("partial credit wins");
		return states;
	},
	check(plan, trace, expected) {
		const inOrder = plan.reverse ? [...ids].reverse() : ids;
		return (
			differs(
				"account terms",
				law,
				trace.find((entry) => entry.checkpoint === "account terms")?.value,
				hasUnknownLiability(plan)
					? []
					: inOrder.map((id) => [id, true, id === "github" && plan.optedIn]),
			) ??
			differs(
				"refusals",
				law,
				trace.find((e) => e.checkpoint === "refusals")?.value,
				hasUnknownLiability(plan)
					? []
					: ids
							.filter((id) => !expected.some((item) => item.id === id))
							.map((id) => ({ id, explained: true })),
			) ??
			differs(
				"ranking",
				law,
				trace.find((entry) => entry.checkpoint === "ranking")?.value,
				expected,
			) ??
			differs(
				"winner",
				law,
				trace.find((entry) => entry.checkpoint === "winner")?.value,
				expected[0]?.id ?? null,
			) ??
			pass
		);
	},
	calibrations: [
		{
			name: "fleet priority overrides lower cost",
			law,
			history: { constructed: "available ARC costs more" },
			corrupt: (trace) =>
				trace.map((entry) =>
					entry.checkpoint === "winner" ? { ...entry, value: "arc" } : entry,
				),
		},
	],
});

const classes = {
	box: {
		provider: "hobo-box-worker",
		backend: "isolated-container",
		label: "hobo-isolated-worker",
		routed: "hobo",
		binding: "inject",
		docker: true,
		isolated: true,
		forks: true,
		org: false,
		optIn: false,
		cpu: 4,
		memory: 16,
	},
	depot: {
		provider: "depot",
		backend: "gh-actions",
		label: "depot-ubuntu-24.04-4",
		routed: "depot-ubuntu-24.04-4",
		binding: "label",
		docker: true,
		isolated: true,
		forks: false,
		org: true,
		optIn: true,
		cpu: 4,
		memory: 16,
	},
	local: {
		provider: "local",
		backend: "gh-actions",
		label: "hobo-local-host",
		routed: "hobo-local-host",
		binding: "label",
		docker: false,
		isolated: false,
		forks: false,
		org: false,
		optIn: false,
		cpu: 4,
		memory: 8,
	},
	arc: {
		provider: "kubernetes",
		backend: "gh-actions",
		label: "hobo-arc",
		routed: "hobo-arc",
		binding: "label",
		docker: true,
		isolated: false,
		forks: false,
		org: false,
		optIn: false,
		cpu: 4,
		memory: 16,
	},
} as const;
const kind = fc.constantFrom(
	"box" as const,
	"depot" as const,
	"local" as const,
	"arc" as const,
);
const capabilities = fc.record({
	kind,
	adapterInput: fc.constantFrom(
		"standard",
		"alternate label",
		"unpriced backend",
		"unknown machine",
		"invalid rate",
	),
	publicRepo: fc.boolean(),
	optIn: fc.boolean(),
	org: fc.boolean(),
	fork: fc.boolean(),
	isolated: fc.boolean(),
	docker: fc.boolean(),
	cpu: fc.integer({ min: 1, max: 5 }),
	memory: fc.integer({ min: 1, max: 17 }),
	healthy: fc.boolean(),
	busy: fc.boolean(),
	maxRate: fc.boolean(),
});
type CapabilityPlan =
	typeof capabilities extends fc.Arbitrary<infer H> ? H : never;
const available: CapabilityPlan = {
	kind: "box",
	adapterInput: "standard",
	publicRepo: false,
	optIn: false,
	org: true,
	fork: false,
	isolated: false,
	docker: false,
	cpu: 4,
	memory: 8,
	healthy: true,
	busy: false,
	maxRate: false,
};
const placementLaw = "fleet-runner-requirements";

oracleProperty({
	id: placementLaw,
	owns: [
		"src/runner-routing/balance.ts#balanceRunnerProviders",
		"src/runner-routing/offers.ts#runnerProvidersFromAccount",
	],
	law: {
		statement:
			"Every proposed job can run on its offered machine exactly when the offer has enough capacity, supports its requirements and has a representable price.",
		authority:
			"docs/design/ci-fleet-balancing.md, Balancing and provider models; packages/internal/ci/src/runner-routing/balance.ts, RUNNER_REFUSAL_CODES",
		limits:
			"Four connected runner machine classes with fresh evidence, established agreements and exact two-minute jobs.",
	},
	histories: {
		arbitrary: capabilities,
		runs: 40,
		fixedSeeds: [127],
		states: ["available", "refusal", "unpriced", "invalid observation"],
		constructed: [
			{
				name: "available shared runner",
				enters: ["available"],
				build: (): CapabilityPlan => ({ ...available, kind: "arc" }),
			},
			{
				name: "a Dagger engine cannot host a GitHub runner",
				enters: ["unpriced"],
				build: (): CapabilityPlan => ({
					...available,
					adapterInput: "unpriced backend",
				}),
			},
			{
				name: "Kubernetes cannot be billed as the Docker box",
				enters: ["unpriced"],
				build: (): CapabilityPlan => ({
					...available,
					kind: "arc",
					adapterInput: "unpriced backend",
				}),
			},
			{
				name: "a provider label without machine or plan terms cannot be placed",
				enters: ["unpriced"],
				build: (): CapabilityPlan => ({
					...available,
					kind: "depot",
					adapterInput: "unknown machine",
				}),
			},
			{
				name: "a negative rate is an invalid observation",
				enters: ["invalid observation"],
				build: (): CapabilityPlan => ({
					...available,
					adapterInput: "invalid rate",
				}),
			},
			{
				name: "the injected box registers its pool alias",
				enters: ["available"],
				build: (): CapabilityPlan => ({
					...available,
					adapterInput: "alternate label",
				}),
			},
			{
				name: "a label-bound runner cannot register the pool alias",
				enters: ["refusal"],
				build: (): CapabilityPlan => ({
					...available,
					kind: "arc",
					adapterInput: "alternate label",
				}),
			},
			{
				name: "Depot requires an organization owner",
				enters: ["refusal"],
				build: (): CapabilityPlan => ({
					...available,
					kind: "depot",
					org: false,
				}),
			},
			{
				name: "shared ARC does not accept fork jobs",
				enters: ["refusal"],
				build: (): CapabilityPlan => ({
					...available,
					kind: "arc",
					fork: true,
				}),
			},
			{
				name: "isolated box lacks required CPU",
				enters: ["refusal"],
				build: (): CapabilityPlan => ({ ...available, cpu: 5 }),
			},
			{
				name: "connected box is unhealthy",
				enters: ["refusal"],
				build: (): CapabilityPlan => ({ ...available, healthy: false }),
			},
			{
				name: "connected box has no free slot",
				enters: ["refusal"],
				build: (): CapabilityPlan => ({ ...available, busy: true }),
			},
			{
				name: "shared ARC admits a job requesting all its memory",
				enters: ["available"],
				build: (): CapabilityPlan => ({
					...available,
					kind: "arc",
					memory: 16,
				}),
			},
			{
				name: "shared ARC lacks required memory",
				enters: ["refusal"],
				build: (): CapabilityPlan => ({
					...available,
					kind: "arc",
					memory: 17,
				}),
			},
			{
				name: "isolated box supplies CI",
				enters: ["available"],
				build: (): CapabilityPlan => ({ ...available, isolated: true }),
			},
			{
				name: "shared ARC cannot isolate",
				enters: ["refusal"],
				build: (): CapabilityPlan => ({
					...available,
					kind: "arc",
					isolated: true,
				}),
			},
			{
				name: "workstation cannot serve Docker",
				enters: ["refusal"],
				build: (): CapabilityPlan => ({
					...available,
					kind: "local",
					docker: true,
				}),
			},
			{
				name: "public Depot needs opt-in",
				enters: ["refusal"],
				build: (): CapabilityPlan => ({
					...available,
					kind: "depot",
					publicRepo: true,
				}),
			},
			{
				name: "public Depot opt-in",
				enters: ["available"],
				build: (): CapabilityPlan => ({
					...available,
					kind: "depot",
					publicRepo: true,
					optIn: true,
				}),
			},
			{
				name: "unrepresentable commitment",
				enters: ["refusal"],
				build: (): CapabilityPlan => ({
					...available,
					kind: "depot",
					maxRate: true,
				}),
			},
		],
	},
	model(h) {
		const host = classes[h.kind];
		const refusals: string[] = [];
		if (h.adapterInput === "alternate label" && h.kind !== "box")
			refusals.push("fleet.label-bound");
		if (!h.healthy) refusals.push("fleet.unhealthy");
		if (h.busy) refusals.push("fleet.capacity");
		if (h.publicRepo && host.optIn && !h.optIn)
			refusals.push("fleet.visibility");
		if (host.org && !h.org) refusals.push("fleet.organization-only");
		if (h.fork && !host.forks) refusals.push("fleet.fork");
		if (h.isolated && !host.isolated) refusals.push("fleet.isolation");
		if (h.docker && !host.docker) refusals.push("fleet.docker");
		if (h.cpu > host.cpu || h.memory > host.memory)
			refusals.push("fleet.machine");
		if (h.maxRate && (h.kind === "depot" || h.kind === "arc"))
			refusals.push("pricing.INVALID_AMOUNT");
		return {
			refusals,
			selection: {
				id: "host",
				provider: host.provider,
				label: host.routed,
				binding: host.binding,
				charge: h.kind === "local" || h.kind === "box" ? 0 : 2,
				usesAllowance: false,
			},
		};
	},
	driver(h, observe) {
		const runnerClass = classes[h.kind];
		const account = create(AccountSchema, {
			id: "a",
			budgetMicros: Number.MAX_SAFE_INTEGER,
			routingStrategy: "min-cost",
			offers: [
				create(OfferSchema, {
					id: "host",
					provider: runnerClass.provider,
					backend:
						h.adapterInput === "unpriced backend"
							? h.kind === "arc"
								? "isolated-container"
								: "dagger"
							: runnerClass.backend,
					runsOn:
						h.adapterInput === "unknown machine"
							? "unpriced-custom-machine"
							: runnerClass.label,
					providerAccountId: "payer",
					priceMicrosPerMinute:
						h.adapterInput === "invalid rate"
							? -1
							: h.kind === "local" || h.kind === "box"
								? 0
								: h.maxRate
									? Number.MAX_SAFE_INTEGER
									: 1,
					concurrency: 1,
					enabled: true,
					bridgeAcknowledged: true,
					observedAt: stamp(now),
					validUntil: stamp(now + 120000),
					budgetMicros: h.kind === "box" ? 0 : Number.MAX_SAFE_INTEGER,
					sourceUrl: "https://example.test/terms",
				}),
			],
		});
		const leases = h.busy
			? [
					create(LeaseSchema, {
						accountId: "a",
						provider: runnerClass.provider,
						providerAccountId: "payer",
						state: "uncertain",
					}),
				]
			: [];
		try {
			const binding =
				h.adapterInput === "alternate label"
					? { queuedOnLabel: "trusted" }
					: undefined;
			const result = balanceRunnerProviders({
				now: stamp(now),
				policy: runnerBudgetPolicy(account),
				exposureMicros: 0,
				activeWork: leases.length,
				allowNewProviderAgreements: false,
				members: runnerProvidersFromAccount(account, leases, {
					catalog: oracleCatalog,
					poolLabel: "hobo",
					extraPoolLabels: ["trusted"],
					unhealthyOfferIds: new Set(h.healthy ? [] : ["host"]),
					publicRepositoryOfferIds: new Set(h.optIn ? ["host"] : []),
				}),
				demand: {
					id: "job",
					...binding,
					minutes: 2,
					repository: {
						visibility: h.publicRepo ? "public" : "private",
						ownerType: h.org ? "organization" : "user",
					},
					needsDocker: h.docker,
					forkPullRequest: h.fork,
					isolationRequired: h.isolated,
					machine: { vcpus: h.cpu, memoryGb: h.memory },
				},
			});
			const choice = result.selected;
			observe(
				"member",
				choice
					? {
							id: choice.memberId,
							provider: choice.provider,
							label: choice.runsOn,
							binding: choice.binding,
							charge: choice.incrementalBilledMicros,
							usesAllowance: choice.usesAllowance,
						}
					: null,
			);
			observe(
				"refused",
				result.refusals.map((item) => item.code),
			);
		} catch (error) {
			observe(
				"error",
				error instanceof TypeError ? "invalid input" : String(error),
			);
		}
	},
	reached: (h, __, expected) => [
		h.adapterInput === "unpriced backend" ||
		(h.adapterInput === "unknown machine" && h.kind !== "box")
			? "unpriced"
			: h.adapterInput === "invalid rate"
				? "invalid observation"
				: expected.refusals.length
					? "refusal"
					: "available",
	],
	check(h, trace, expected) {
		const choice = trace.find((entry) => entry.checkpoint === "member")?.value;
		const actual = trace.find((entry) => entry.checkpoint === "refused")?.value;
		if (
			h.adapterInput === "unpriced backend" ||
			(h.adapterInput === "unknown machine" && h.kind !== "box")
		)
			return (
				differs("member", placementLaw, choice, null) ??
				differs("refused", placementLaw, actual, []) ??
				pass
			);
		if (h.adapterInput === "invalid rate")
			return (
				differs(
					"error",
					placementLaw,
					trace.find((e) => e.checkpoint === "error")?.value,
					"invalid input",
				) ?? pass
			);
		if (!expected.refusals.length)
			return (
				differs("member", placementLaw, choice, expected.selection) ??
				differs("refused", placementLaw, actual, []) ??
				pass
			);
		const member = differs("member", placementLaw, choice, null);
		if (member) return member;
		const recognized =
			Array.isArray(actual) &&
			actual.length === 1 &&
			expected.refusals.includes(String(actual[0]));
		return (
			differs("applicable refusal", placementLaw, recognized, true) ?? pass
		);
	},
	calibrations: [
		{
			name: "assign an isolated job to shared ARC",
			law: placementLaw,
			history: { constructed: "shared ARC cannot isolate" },
			corrupt: (trace) =>
				trace.map((entry) =>
					entry.checkpoint === "member" ? { ...entry, value: "arc" } : entry,
				),
		},
	],
});

const liability = fc.record({
	scope: fc.constantFrom(
		"current",
		"prior-period",
		"other-tenant",
		"other-budget",
		"standalone",
	),
	localAccount: fc.boolean(),
	state: fc.constantFrom("running", "uncertain", "completed", "cancelled"),
	paid: fc.integer({ min: 1, max: 100 }),
	settlement: fc.constantFrom(-1, 0, 1),
	unknownPayer: fc.boolean(),
});
const ledgerHistory = fc.record({
	shared: fc.boolean(),
	observed: fc.boolean(),
	charges: fc.array(liability, { minLength: 1, maxLength: 6 }),
});
type FleetLedger =
	typeof ledgerHistory extends fc.Arbitrary<infer H> ? H : never;
const scopedCharge: FleetLedger["charges"][number] = {
	scope: "current",
	localAccount: false,
	state: "uncertain",
	paid: 80,
	settlement: 1,
	unknownPayer: false,
};
const scopeLaw = "fleet-shared-budget-exposure";
oracleProperty({
	id: scopeLaw,
	owns: [
		"src/runner-routing/offers.ts#runnerAccountExposure",
		"src/runner-routing/offers.ts#runnerBudgetPolicy",
		"src/runner-routing/offers.ts#runnerProvidersFromAccount",
	],
	law: {
		statement:
			"Fleet exposure includes every outstanding hold and newly settled charge in the current financial scope. An unidentified payer on a live or completed liability in that scope blocks placement.",
		authority:
			"docs/design/shared-budget-policy.md, Rubber-duck walkthrough (shared financial binding, retired periods, and pinned payers); packages/internal/ci/README.md, CI allocation routing",
		limits:
			"Manual shared periods and standalone CI accounts, one observed offer, valid bounded amounts, and settlements before, at, or after the account observation.",
	},
	histories: {
		arbitrary: ledgerHistory,
		runs: 35,
		fixedSeeds: [3049],
		states: ["charge", "no local update", "unknown payer"],
		constructed: [
			{
				name: "other CI account holds the current budget",
				enters: ["charge"],
				build: () => ({
					shared: true,
					observed: true,
					charges: [scopedCharge],
				}),
			},
			{
				name: "prior-period charge on this CI account",
				enters: ["no local update"],
				build: () => ({
					shared: true,
					observed: false,
					charges: [
						{
							...scopedCharge,
							scope: "prior-period",
							localAccount: true,
							state: "completed",
						},
					],
				}),
			},
			{
				name: "other CI account lost the current hold's payer",
				enters: ["unknown payer"],
				build: () => ({
					shared: true,
					observed: false,
					charges: [{ ...scopedCharge, unknownPayer: true }],
				}),
			},
			{
				name: "standalone account ignores another account",
				enters: ["no local update"],
				build: () => ({
					shared: false,
					observed: true,
					charges: [scopedCharge],
				}),
			},
			{
				name: "payer snapshot already includes charge",
				enters: ["no local update"],
				build: () => ({
					shared: true,
					observed: true,
					charges: [{ ...scopedCharge, state: "completed", settlement: -1 }],
				}),
			},
			{
				name: "settlement at the observation cutoff",
				enters: ["charge"],
				build: () => ({
					shared: true,
					observed: true,
					charges: [{ ...scopedCharge, settlement: 0, state: "completed" }],
				}),
			},
		],
	},
	model(h) {
		let exposureMicros = 5;
		let activeWork = 0;
		let payerExposure = 11;
		let payerJobs = 0;
		let creditMinutes = 12;
		let unknown = false;
		for (const charge of h.charges) {
			if (!charge.unknownPayer && charge.state !== "cancelled") {
				if (charge.state !== "completed" || charge.settlement >= 0) {
					payerExposure += charge.paid;
					creditMinutes -= charge.state === "completed" ? 3 : 2;
				}
				if (charge.state !== "completed") payerJobs++;
			}
			const applies =
				h.shared && charge.scope !== "standalone"
					? charge.scope === "current"
					: charge.localAccount;
			if (!applies || charge.state === "cancelled") continue;
			if (charge.unknownPayer) unknown = true;
			if (charge.state === "completed") {
				if (!h.observed || charge.settlement >= 0)
					exposureMicros += charge.paid;
			} else {
				exposureMicros += charge.paid;
				activeWork++;
			}
		}
		return {
			exposureMicros,
			activeWork,
			ceilingMicros: 1000,
			unknown,
			payer: {
				id: "host",
				exposure: payerExposure,
				jobs: payerJobs,
				credits: String(Math.max(creditMinutes, 0)),
			},
		};
	},
	driver(h, observe) {
		const account = create(AccountSchema, {
			id: "repo",
			spentMicros: 5,
			budgetMicros: 1000,
			usageObservedAt: h.observed ? stamp(now) : "",
			offers: [
				{
					id: "host",
					spentMicros: 11,
					freeMinutes: 12,
					observedAt: stamp(now),
					provider: "github",
					backend: "gh-actions",
					providerAccountId: "payer",
					runsOn: "ubuntu-24.04",
				},
			],
		});
		if (h.shared)
			account.budgetPolicy = {
				schemaVersion: "hobo.budget-policy/v1",
				tenantId: "tenant",
				budgetId: "shared",
				periodId: "current",
				revision: "r1",
				workloads: ["ci"],
				currency: "USD",
				limitMicros: 1000,
				objective: "min-cost",
				enforcement: "conservative",
				periodKind: "manual",
				constraints: [],
			};
		const leases = h.charges.map((charge) =>
			create(LeaseSchema, {
				accountId: charge.localAccount ? "repo" : "second-repo",
				provider: "github",
				providerAccountId: charge.unknownPayer ? "" : "payer",
				budgetTenantId:
					charge.scope === "standalone"
						? ""
						: charge.scope === "other-tenant"
							? "separate"
							: "tenant",
				budgetId:
					charge.scope === "standalone"
						? ""
						: charge.scope === "other-budget"
							? "separate"
							: "shared",
				budgetPeriodId:
					charge.scope === "standalone"
						? ""
						: charge.scope === "prior-period"
							? "prior"
							: "current",
				state: charge.state,
				reservedPaidMicros: charge.paid,
				reservedFreeMinutes: 2,
				billedFreeMinutes: 3,
				paidMicros: charge.paid,
				usageCompletedAt: stamp(now + charge.settlement),
			}),
		);
		try {
			const policy = runnerBudgetPolicy(account);
			observe("policy", {
				tenant: policy.tenantId,
				budget: policy.budgetId,
				period: policy.periodId,
				revision: policy.revision,
				limit: policy.limitMicros,
				objective: policy.objective,
				enforcement: policy.enforcement,
				workloads: policy.workloads,
				periodKind: policy.periodKind,
				constraints: policy.constraints,
				currency: policy.currency,
				schemaVersion: policy.schemaVersion,
			});
			observe("exposure", runnerAccountExposure(account, leases));
			observe(
				"members",
				runnerProvidersFromAccount(account, leases, {
					catalog: oracleCatalog,
					poolLabel: "hobo",
				}).map((member) => ({
					id: member.model.id,
					exposure: member.payerExposureMicros,
					jobs: member.activeJobs,
					credits: member.commercial.allowanceRemainingMinutes,
				})),
			);
		} catch (error) {
			observe("error", String(error));
		}
	},
	reached: (_, __, expected) => [
		expected.unknown
			? "unknown payer"
			: expected.exposureMicros > 5
				? "charge"
				: "no local update",
	],
	check(h, trace, expected) {
		const { unknown, payer, ...totals } = expected;
		return (
			differs(
				"policy",
				scopeLaw,
				trace.find((e) => e.checkpoint === "policy")?.value,
				{
					tenant: h.shared ? "tenant" : "repo",
					budget: h.shared ? "shared" : "ci-account",
					period: h.shared ? "current" : "manual",
					revision: h.shared ? "r1" : "account",
					limit: 1000,
					objective: "min-cost",
					enforcement: "conservative",
					workloads: ["ci"],
					periodKind: "manual",
					constraints: [],
					currency: "USD",
					schemaVersion: "hobo.budget-policy/v1",
				},
			) ??
			differs(
				"exposure",
				scopeLaw,
				trace.find((e) => e.checkpoint === "exposure")?.value,
				totals,
			) ??
			differs(
				"members",
				scopeLaw,
				trace.find((e) => e.checkpoint === "members")?.value,
				unknown ? [] : [payer],
			) ??
			pass
		);
	},
	calibrations: [
		{
			name: "omit another account's shared hold",
			law: scopeLaw,
			history: { constructed: "other CI account holds the current budget" },
			corrupt: (trace) =>
				trace.map((entry) =>
					entry.checkpoint === "exposure"
						? {
								...entry,
								value: {
									exposureMicros: 5,
									activeWork: 0,
									ceilingMicros: 1000,
								},
							}
						: entry,
				),
		},
	],
});
