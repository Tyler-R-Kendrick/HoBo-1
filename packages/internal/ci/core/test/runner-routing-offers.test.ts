import { create } from "@bufbuild/protobuf";
import { FleetCapacitySchema } from "@hobo/fleet-core";
import { describe, expect, it } from "vitest";
import {
	RUNNER_FINANCIAL_MODELS,
	runnerFinancialModel,
	runnerModelForOffer,
	runnerOfferCatalog,
} from "../../../providers/ci/gh-actions/src/runner-financial-catalog.js";
import {
	AccountSchema,
	LeaseSchema,
	OfferSchema,
} from "../src/_generated/ci_pb.js";
import {
	balanceRunnerProviders,
	modelledOfferTerms,
	runnerAccountExposure,
	runnerBudgetPolicy,
	runnerProvidersFromAccount,
} from "../src/runner-routing/index.js";

const NOW = "2026-11-10T00:00:00Z";

function offer(
	id: string,
	provider: string,
	runsOn: string,
	fields: Partial<Parameters<typeof create<typeof OfferSchema>>[1]> = {},
) {
	return create(OfferSchema, {
		id,
		provider,
		providerAccountId: `${provider}-account`,
		enabled: true,
		runsOn,
		budgetMicros: 10_000_000,
		concurrency: 3,
		observedAt: "2026-11-09T00:00:00Z",
		validUntil: "2026-12-09T00:00:00Z",
		sourceUrl: "https://example.test/rates",
		backend: "gh-actions",
		bridgeAcknowledged: true,
		...fields,
	});
}

function account(routingStrategy = "") {
	return create(AccountSchema, {
		id: "hobo-labs",
		budgetMicros: 5_000_000,
		maxRuntimeMinutes: 9,
		startupMinutes: 1,
		routingStrategy,
		offers: [
			offer("box", "hobo-box-worker", "hobo-isolated-worker", {
				backend: "isolated-container",
				budgetMicros: 0,
			}),
			offer("arc", "kubernetes", "hobo-arc", { backend: "gh-actions" }),
			offer("blacksmith", "blacksmith", "blacksmith-4vcpu-ubuntu-2404", {
				freeMinutes: 1500,
				priceMicrosPerMinute: 8000,
			}),
			offer("github", "github", "ubuntu-24.04"),
			offer("sandbox", "vercel", "sandbox", { backend: "sandbox" }),
		],
	});
}

function lease(
	offerId: string,
	state: string,
	fields: Partial<Parameters<typeof create<typeof LeaseSchema>>[1]> = {},
) {
	const source = account().offers.find((item) => item.id === offerId);
	return create(LeaseSchema, {
		provider: source?.provider ?? "",
		providerAccountId: source?.providerAccountId ?? "",
		accountId: "hobo-labs",
		offerId,
		state,
		...fields,
	});
}

describe("runner provider offers", () => {
	it.each(["", "  ", "depot-account"])(
		"refuses an unidentifiable or duplicated payer %j",
		(native) => {
			const a = account();
			a.offers = [
				offer("first", "depot", "depot-ubuntu-24.04-4"),
				offer("second", "depot", "depot-ubuntu-24.04-4", {
					providerAccountId: native,
				}),
			];
			expect(
				runnerProvidersFromAccount(a, [], {
					catalog: runnerOfferCatalog,
					poolLabel: "hobo",
				}),
			).toEqual([]);
		},
	);
	it("maps runner hosts to their financial models", () => {
		const [, , blacksmith, , sandbox] = account().offers;
		if (!blacksmith || !sandbox) throw new Error("fixture");
		expect(runnerModelForOffer(sandbox)).toBeUndefined();
		expect(runnerModelForOffer(blacksmith)?.id).toBe("blacksmith-4vcpu");
	});

	it("turns a model into the rate an operator would observe for an offer", () => {
		const blacksmith = runnerFinancialModel("blacksmith-4vcpu");
		const agent37 = runnerFinancialModel("agent37-vm-4vcpu");
		if (!blacksmith || !agent37) throw new Error("fixture");
		expect(modelledOfferTerms(blacksmith)).toMatchObject({
			priceMicrosPerMinute: 8000,
			freeMinutes: 1500,
			sourceUrl: "https://www.blacksmith.sh/pricing",
		});
		expect(modelledOfferTerms(agent37)).toMatchObject({
			priceMicrosPerMinute: 522,
			freeMinutes: 0,
			concurrency: 3,
		});
		for (const model of RUNNER_FINANCIAL_MODELS)
			expect(
				Number.isSafeInteger(modelledOfferTerms(model).priceMicrosPerMinute),
				model.id,
			).toBe(true);
	});

	it("builds one member per priced offer from the account's own facts", () => {
		const leases = [
			lease("box", "running"),
			lease("box", "reserved"),
			lease("blacksmith", "running", {
				reservedFreeMinutes: 10,
				reservedPaidMicros: 0,
			}),
			lease("blacksmith", "completed", {
				billedFreeMinutes: 90,
				paidMicros: 40_000,
			}),
			lease("box", "expired"),
		];
		const members = runnerProvidersFromAccount(account(), leases, {
			catalog: runnerOfferCatalog,
			poolLabel: "hobo",
		});
		expect(members.map((member) => member.model.id)).toEqual([
			"box",
			"arc",
			"blacksmith",
			"github",
		]);
		const [box, , blacksmith] = members;
		expect(box).toMatchObject({
			activeJobs: 2,
			concurrency: 3,
			model: { binding: "inject", runsOn: "hobo", usdPerMinute: "0.000000" },
		});
		expect(blacksmith).toMatchObject({
			activeJobs: 1,
			payer: "blacksmith:blacksmith-account",
			payerExposureMicros: 40_000,
			commercial: { subscribed: true, allowanceRemainingMinutes: "1400" },
			model: {
				binding: "label",
				runsOn: "blacksmith-4vcpu-ubuntu-2404",
				usdPerMinute: "0.008000",
				monthlyFreeMinutes: "1500",
			},
		});
	});

	it("reads the hobo provider's health and active jobs from the fleet's capacity", () => {
		const leases = [lease("box", "running"), lease("arc", "running")];
		const capacity = create(FleetCapacitySchema, {
			live: 2,
			healthy: 2,
			totalSlots: 5,
			freeSlots: 1,
		});
		const [box, arc] = runnerProvidersFromAccount(account(), leases, {
			catalog: runnerOfferCatalog,
			poolLabel: "hobo",
			hoboCapacity: capacity,
		});
		expect(box).toMatchObject({ activeJobs: 4, concurrency: 3, healthy: true });
		expect(arc).toMatchObject({ activeJobs: 1, healthy: true });

		const [sick] = runnerProvidersFromAccount(account(), [], {
			catalog: runnerOfferCatalog,
			poolLabel: "hobo",
			hoboCapacity: create(FleetCapacitySchema, {
				live: 1,
				healthy: 0,
				totalSlots: 2,
				freeSlots: 2,
			}),
		});
		expect(sick).toMatchObject({
			activeJobs: 0,
			concurrency: 2,
			healthy: false,
		});

		const [quiet] = runnerProvidersFromAccount(account(), [], {
			catalog: runnerOfferCatalog,
			poolLabel: "hobo",
			hoboCapacity: create(FleetCapacitySchema, {}),
		});
		expect(quiet).toMatchObject({
			activeJobs: 0,
			concurrency: 0,
			healthy: false,
		});
		const decided = balanceRunnerProviders({
			members: [quiet].flatMap((member) => (member ? [member] : [])),
			demand: {
				id: "acme/app:1:1:1",
				minutes: 5,
				repository: { visibility: "private", ownerType: "organization" },
				forkPullRequest: false,
				needsDocker: true,
				isolationRequired: true,
			},
			policy: runnerBudgetPolicy(account()),
			exposureMicros: 0,
			activeWork: 0,
			now: NOW,
			allowNewProviderAgreements: false,
		});
		expect(decided.refusals[0]?.code).toBe("fleet.unhealthy");
	});

	it("gives an account without an authored policy its own ceiling as the policy", () => {
		const derived = runnerBudgetPolicy(account("maximize-credits"));
		expect(derived).toMatchObject({
			tenantId: "hobo-labs",
			limitMicros: 5_000_000,
			objective: "maximize-credits",
			constraints: [],
		});
		const authored = create(AccountSchema, {
			...account(),
			budgetPolicy: {
				schemaVersion: "hobo.budget-policy/v1",
				tenantId: "hobo-labs",
				budgetId: "engineering",
				periodId: "2026-11",
				revision: "r7",
				workloads: ["ci"],
				currency: "USD",
				limitMicros: 9_000_000,
				objective: "min-cost",
				enforcement: "conservative",
				periodKind: "manual",
				constraints: [],
			},
		});
		expect(runnerBudgetPolicy(authored)).toMatchObject({
			budgetId: "engineering",
			revision: "r7",
			limitMicros: 9_000_000,
		});
	});

	it("ranks the account's eligible offers by their complete projected cost", () => {
		const spill = (
			boxJobs: number,
			arcJobs: number,
			isolationRequired = false,
		) => {
			const leases = [
				...Array.from({ length: boxJobs }, () => lease("box", "running")),
				...Array.from({ length: arcJobs }, () => lease("arc", "running")),
			];
			const current = account();
			return balanceRunnerProviders({
				members: runnerProvidersFromAccount(current, leases, {
					catalog: runnerOfferCatalog,
					poolLabel: "hobo",
				}),
				demand: {
					id: "Hobo-Labs/HoBo:1:2:1",
					minutes: 10,
					repository: { visibility: "public", ownerType: "organization" },
					forkPullRequest: false,
					needsDocker: true,
					isolationRequired,
				},
				policy: runnerBudgetPolicy(current),
				...runnerAccountExposure(current, leases),
				now: NOW,
				allowNewProviderAgreements: false,
			}).ranking.map((choice) => choice.memberId);
		};
		expect(spill(0, 0)).toEqual(["blacksmith", "box", "arc", "github"]);
		expect(spill(3, 0)).toEqual(["blacksmith", "arc", "github"]);
		expect(spill(3, 3)).toEqual(["blacksmith", "github"]);
		// A job that needs its own machine never lands on the shared cluster.
		expect(spill(3, 0, true)).toEqual(["blacksmith", "github"]);
	});

	it("excludes enabled offers whose bridge is unacknowledged from placement", () => {
		const current = account();
		const unacknowledged = create(AccountSchema, {
			...current,
			offers: current.offers.map((offer) => ({
				...offer,
				bridgeAcknowledged: false,
			})),
		});
		const members = runnerProvidersFromAccount(unacknowledged, [], {
			catalog: runnerOfferCatalog,
			poolLabel: "hobo",
		});
		expect(members.length).toBeGreaterThan(0);
		expect(members.every((member) => !member.enabled)).toBe(true);
	});

	it("does not count usage the offer's observation already covers", () => {
		const leases = [
			lease("blacksmith", "completed", {
				billedFreeMinutes: 500,
				paidMicros: 70_000,
				settledAt: "2026-11-01T00:00:00Z",
			}),
			lease("blacksmith", "completed", {
				billedFreeMinutes: 90,
				paidMicros: 40_000,
				settledAt: "2026-11-09T12:00:00Z",
			}),
		];
		const blacksmith = runnerProvidersFromAccount(account(), leases, {
			catalog: runnerOfferCatalog,
			poolLabel: "hobo",
		}).find((member) => member.model.id === "blacksmith");
		expect(blacksmith).toMatchObject({
			payerExposureMicros: 40_000,
			commercial: { allowanceRemainingMinutes: "1410" },
		});
		const observed = create(AccountSchema, {
			...account(),
			usageObservedAt: "2026-11-09T00:00:00Z",
		});
		expect(runnerAccountExposure(observed, leases).exposureMicros).toBe(40_000);
	});

	it("keeps free credits and occupied slots on the original payer after an offer rename", () => {
		const current = account();
		const blacksmith = current.offers.find((item) => item.id === "blacksmith");
		if (!blacksmith) throw new Error("missing offer");
		const running = lease("blacksmith", "running", {
			reservedFreeMinutes: 100,
		});
		blacksmith.id = "renamed";
		const member = runnerProvidersFromAccount(current, [running], {
			catalog: runnerOfferCatalog,
			poolLabel: "hobo",
		}).find((item) => item.model.id === "renamed");
		expect(member?.commercial.allowanceRemainingMinutes).toBe("1400");
		expect(member?.activeJobs).toBe(1);
		running.providerAccountId = "";
		expect(
			runnerProvidersFromAccount(current, [running], {
				catalog: runnerOfferCatalog,
				poolLabel: "hobo",
			}),
		).toEqual([]);
	});

	it("counts leases booked under previous offer names against the current payer", () => {
		const shared = create(AccountSchema, {
			...account(),
			offers: [offer("depot-current", "depot", "depot-ubuntu-24.04-4")],
		});
		const held = (offerId: string) =>
			lease(offerId, "running", {
				provider: "depot",
				providerAccountId: "depot-account",
				reservedPaidMicros: 600_000,
			});
		const members = runnerProvidersFromAccount(
			shared,
			[held("depot-small"), held("depot-large")],
			{ catalog: runnerOfferCatalog, poolLabel: "hobo" },
		);
		expect(members.map((member) => member.payerExposureMicros)).toEqual([
			1_200_000,
		]);
		expect(members.map((member) => member.activeJobs)).toEqual([2]);
	});

	it("takes the ceiling the operator set, not the catalog's, and carries the offer's budget", () => {
		const raised = create(AccountSchema, {
			...account(),
			offers: [offer("github", "github", "ubuntu-24.04", { concurrency: 60 })],
		});
		const [github] = runnerProvidersFromAccount(raised, [], {
			catalog: runnerOfferCatalog,
			poolLabel: "hobo",
		});
		expect(github?.concurrency).toBe(60);
		expect(github?.model.concurrency).toBeUndefined();
		expect(github?.payerBudgetMicros).toBe(10_000_000);
	});

	it("leaves out a backend that hosts no runner and lets the pool serve its other labels", () => {
		const mixed = create(AccountSchema, {
			...account(),
			offers: [
				offer("box", "hobo-box-worker", "hobo-isolated-worker", {
					backend: "isolated-container",
					budgetMicros: 0,
				}),
				offer("engine", "kubernetes", "dagger-engine", { backend: "dagger" }),
			],
		});
		const members = runnerProvidersFromAccount(mixed, [], {
			catalog: runnerOfferCatalog,
			poolLabel: "hobo",
			extraPoolLabels: ["hobo-trunk"],
		});
		expect(members.map((member) => member.model.id)).toEqual(["box"]);
		expect(members[0]?.servesLabels).toEqual(["hobo-trunk"]);
	});

	it("counts held and settled money as exposure", () => {
		expect(
			runnerAccountExposure(account(), [
				lease("blacksmith", "running", { reservedPaidMicros: 80_000 }),
				lease("blacksmith", "completed", { paidMicros: 40_000 }),
				lease("blacksmith", "expired", { reservedPaidMicros: 999 }),
			]),
		).toEqual({
			exposureMicros: 120_000,
			activeWork: 1,
			ceilingMicros: 5_000_000,
		});
	});
});
