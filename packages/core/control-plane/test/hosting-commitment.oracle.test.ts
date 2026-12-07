import { createHash } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import type { JsonObject } from "@hobo/core/json";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import {
	HostingBudgetSnapshotSchema,
	HostingEntitlementSchema,
	HostingPriceQuoteSchema,
} from "../src/_generated/hosting_planning_pb.js";
import {
	canonicalHostingEvidence,
	createHostingPlanningPass,
	type HostingPlanningInput,
	hostingBudgetHeadroom,
} from "../src/planner/hosting-budget.js";
import { matchResource } from "../src/planner/matching.js";
import type { ResourceDefinition } from "../src/registry/catalog.js";

const resources = ["app", "worker", "archive"] as const;
const payers = ["a", "b"] as const;
type Payer = (typeof payers)[number];
const definitions = payers.map(
	(payer): ResourceDefinition => ({
		id: payer,
		providerId: payer,
		port: "compute",
		features: [],
		regions: ["us"],
		specificity: 1,
		priority: 0,
		cost: { sku: payer, marginalPrice: "1", unit: "request" },
		satisfies: () => ({ kind: "full" }),
	}),
);
const registry = {
	catalogHash: "sha256:fixture",
	definitions: () => definitions,
	providers: () => [...payers],
};
const histories = [
	"full budget",
	"exact parent ceiling",
	"one micro above parent ceiling",
	"overdrawn parent",
	"exact payer ceiling",
	"one micro above payer ceiling",
	"previous payer exposure",
	"already over policy",
	"shared work ceiling",
	"shared duration ceiling",
	"payer period ends after horizon",
	"payer expires before quote",
	"unobserved constrained payer",
	"foreign tenant",
	"duplicate payer",
	"expired parent",
	"expired payer",
	"future payer",
	"stale payer",
	"different currency",
	"unselected payer observation expires",
	"selected credit expires first",
	"partially spent promotion",
	"selected alternate payer expires first",
	"third payer claim",
] as const;
type Situation = (typeof histories)[number];
function terms(which: Situation) {
	return {
		parentCap:
			which === "exact parent ceiling"
				? 21
				: which === "one micro above parent ceiling"
					? 20
					: which === "overdrawn parent"
						? 8
						: 100,
		aCap:
			which === "third payer claim"
				? 23
				: which === "exact payer ceiling"
					? 21
					: which === "one micro above payer ceiling" ||
							which === "selected alternate payer expires first"
						? 20
						: 100,
		policyA:
			which === "unselected payer observation expires"
				? 10
				: which === "previous payer exposure"
					? 20
					: which === "already over policy"
						? 9
						: 100,
		workCap: which === "shared work ceiling" ? 10 : 100,
		duration: which === "shared duration ceiling" ? 150 : 1000,
		aPeriodEnd: which === "payer period ends after horizon" ? 250 : 500,
		bValid: which === "selected alternate payer expires first" ? 190 : 460,
		aValid:
			which === "payer expires before quote" ||
			which === "unselected payer observation expires"
				? 190
				: 450,
	};
}
function evidence(which: Situation) {
	const t = terms(which);
	const budget = create(HostingBudgetSnapshotSchema, {
		budgetId: "hosting",
		tenantId: "tenant",
		scopeId: "camp",
		periodId: "parent-month",
		policyRevision: "r7",
		ledgerSeq: 17,
		currency: "USD",
		periodStartMs: 50,
		periodEndMs: 500,
		capMicros: t.parentCap,
		settledMicros: 1,
		committedMicros: 2,
		unresolvedMicros: 3,
		recoveryReserveMicros: 4,
		observedAtMs: 90,
		validUntilMs: which === "expired parent" ? 100 : 490,
	});
	const providerBudgets = payers.map((account) => ({
		...budget,
		budgetId: `payer-${account}`,
		providerAccountId: account,
		periodId: `funding-${account}`,
		tenantId:
			account === "a" && which === "foreign tenant" ? "other" : budget.tenantId,
		currency: account === "a" && which === "different currency" ? "GBP" : "USD",
		periodEndMs: account === "a" ? t.aPeriodEnd : 500,
		validUntilMs:
			account === "a" ? (which === "expired payer" ? 100 : t.aValid) : t.bValid,
		observedAtMs:
			account === "a" && which === "stale payer"
				? 89
				: account === "a" && which === "future payer"
					? 101
					: 90,
		capMicros: account === "a" ? t.aCap : 100,
		settledMicros: account === "a" ? 1 : 0,
		committedMicros: account === "a" ? 2 : 0,
		unresolvedMicros: account === "a" ? 3 : 0,
		recoveryReserveMicros: account === "a" ? 4 : 0,
	}));
	if (which === "duplicate payer" && providerBudgets[0])
		providerBudgets.push(providerBudgets[0]);
	const policy: JsonObject = {
		schemaVersion: "hobo.budget-policy/v1",
		tenantId: "tenant",
		budgetId: "hosting",
		periodId: "parent-month",
		revision: "r7",
		workloads: ["hosting"],
		currency: "USD",
		limitMicros: 100,
		objective: "min-cost",
		enforcement: "strict",
		periodKind: "manual",
		constraints: [
			{
				key: "provider.cost",
				target: "a",
				unit: "USD.micros",
				workload: "hosting",
				maximum: t.policyA,
			},
			{
				key: "work.cost",
				unit: "USD.micros",
				workload: "hosting",
				maximum: t.workCap,
			},
			{
				key: "work.duration",
				unit: "ms",
				workload: "hosting",
				maximum: t.duration,
			},
		],
	};
	return {
		budget,
		nowMs: 100,
		horizonEndMs: 200,
		maxObservationAgeMs: 10,
		budgetPolicy: policy,
		quotes: resources
			.flatMap((resourceName, index) =>
				payers.map((payer) =>
					create(HostingPriceQuoteSchema, {
						id: `${resourceName}-${payer}`,
						resourceName,
						definitionId: payer,
						providerId: payer,
						providerAccountId: payer,
						currency: "USD",
						rateMicros: payer === "a" ? 3 : 4,
						billingUnit: "request",
						observedAtMs: 100,
						validUntilMs: payer === "a" ? 330 : 370,
						liabilityEndsAtMs: payer === "a" ? 250 + 10 * index : 240,
						entitlementId: payer === "a" ? "promotion" : "",
						source: "native quote",
					}),
				),
			)
			.reverse(),
		usages: resources
			.map((resourceName) => ({
				resourceName,
				unit: "request",
				expectedQuantity: 1,
				boundedQuantity: 2,
			}))
			.reverse(),
		entitlements: [
			create(HostingEntitlementSchema, {
				id: "unused",
				providerAccountId: "b",
				currency: "USD",
				unit: "micros",
				remainingQuantity: 0,
				validUntilMs: 500,
				periodId: "parent-month",
			}),
			create(HostingEntitlementSchema, {
				id: "promotion",
				providerAccountId: "a",
				currency: "USD",
				unit: "micros",
				remainingQuantity: which === "partially spent promotion" ? 8 : 1,
				validUntilMs: which === "selected credit expires first" ? 200 : 500,
				periodId: "parent-month",
			}),
		],
		providerBudgets:
			which === "unobserved constrained payer" ? [] : providerBudgets.reverse(),
	} satisfies HostingPlanningInput;
}
const refused = [
	"already over policy",
	"unobserved constrained payer",
	"foreign tenant",
	"duplicate payer",
	"expired parent",
	"expired payer",
	"future payer",
	"stale payer",
	"different currency",
];
function model(which: Situation) {
	if (refused.includes(which)) return { opened: false };
	const t = terms(which);
	let credit = which === "partially spent promotion" ? 8 : 1,
		expected = 0,
		reserved = 0,
		expires = Math.min(490, t.aValid, t.aPeriodEnd);
	const held = { a: 0, b: 0 },
		selections: string[] = [],
		claims: number[] = [];
	for (const [i, name] of resources.entries()) {
		let selected: Payer | undefined;
		for (const payer of payers) {
			const price = payer === "a" ? 3 : 4,
				deduct = payer === "a" ? Math.min(credit, price * 2) : 0,
				bound = price * 2 - deduct;
			const liability = payer === "a" ? 250 + 10 * i : 240;
			if (
				reserved + bound > Math.max(0, t.parentCap - 10) ||
				reserved + bound > t.workCap ||
				(payer === "a" &&
					(held.a + bound > t.aCap - 10 ||
						10 + held.a + bound > t.policyA ||
						liability > t.aPeriodEnd)) ||
				liability - 100 > t.duration
			)
				continue;
			selected = payer;
			if (deduct) {
				credit -= deduct;
				if (which === "selected credit expires first")
					expires = Math.min(expires, 200);
			}
			held[payer] += bound;
			reserved += bound;
			expected += Math.max(0, price - deduct);
			expires = Math.min(
				expires,
				payer === "a" ? 330 : 370,
				payer === "a" ? t.aValid : t.bValid,
				payer === "a" ? t.aPeriodEnd : 500,
			);
			claims.push(deduct);
			break;
		}
		selections.push(`${name}:${selected ?? "refused"}`);
	}
	return {
		opened: true,
		selections,
		claims,
		expected,
		reserved,
		expires,
		held,
		headroom: Math.max(0, t.parentCap - 10),
		identity: ["hosting", "tenant", "camp", "parent-month", "r7", 17, "USD"],
		pinned: true,
		duplicateBlocked: reserved > 0,
		hashValid: true,
		refusalsAtomic: true,
	};
}
const law =
	"each committed resource spends the remaining payer and parent allowance exactly once";
oracleProperty({
	id: "hosting-multi-resource-commitment",
	owns: [
		"src/planner/hosting-budget.ts#createHostingPlanningPass",
		"src/planner/hosting-budget.ts#validateBudget",
		"src/planner/hosting-budget.ts#hostingBudgetHeadroom",
		"src/planner/hosting-budget.ts#hostingBudgetExposure",
		"src/planner/hosting-budget.ts#pinProviderWindow",
		"src/planner/hosting-budget.ts#checkPolicy",
		"src/planner/hosting-budget.ts#commit",
		"src/planner/hosting-budget.ts#commitment",
	],
	law: {
		statement:
			"Three placements can spend each confirmed provider allocation, shared promotion and parent allowance only once. The digest pins the selected charges and all supplied financial evidence; each billed payer funds the complete liability.",
		authority:
			"docs/design/hosting-budget-transitions.md, Money and periods; docs/design/shared-budget-policy.md, Measurements; packages/cloud/README.md, Budget-aware hosting placement",
		limits:
			"Three services, two independently capped payers, a one-microdollar promo and a three-control shared policy. No provider effects or real ledger writes.",
	},
	histories: [...histories],
	model,
	driver(which, observe) {
		const input = evidence(which);
		let planner: ReturnType<typeof createHostingPlanningPass>;
		try {
			planner = createHostingPlanningPass(input);
		} catch {
			observe("placement", { opened: false });
			return;
		}
		const selections: string[] = [],
			claims: number[] = [],
			held = { a: 0, b: 0 };
		let duplicateBlocked = false,
			refusalsAtomic = true;
		try {
			for (const name of resources) {
				const result = matchResource(
					{
						name,
						port: "compute",
						require: [],
						prefer: [],
						negotiation: "require",
						deps: [],
						objective: "min-cost",
					},
					registry,
					undefined,
					planner,
				);
				const before = planner.commitment().commitmentHash;
				if (!result.ok) {
					selections.push(`${name}:refused`);
					try {
						if (!definitions[0]) throw new Error("missing definition");
						planner.commit(name, definitions[0]);
						refusalsAtomic = false;
					} catch {
						refusalsAtomic &&= planner.commitment().commitmentHash === before;
					}
					continue;
				}
				const allocation = planner.commit(name, result.definition);
				selections.push(`${name}:${allocation.definitionId}`);
				claims.push(allocation.reservedEntitlementQuantity);
				for (const charge of allocation.providerCharges) {
					if (
						charge.providerAccountId === "a" ||
						charge.providerAccountId === "b"
					)
						held[charge.providerAccountId] += charge.reservedMicros;
				}
				const committed = planner.commitment().commitmentHash;
				try {
					planner.commit(name, result.definition);
				} catch {
					duplicateBlocked = planner.commitment().commitmentHash === committed;
				}
			}
			const { commitmentHash, ...body } = planner.commitment();
			const { evidence: captured } = body;
			const pinned =
				captured.quotes.map((q) => q.id).join(",") ===
					"app-a,app-b,archive-a,archive-b,worker-a,worker-b" &&
				captured.usages.map((u) => u.resourceName).join(",") ===
					"app,archive,worker" &&
				captured.providerBudgets.map((p) => p.providerAccountId).join(",") ===
					"a,b" &&
				canonicalHostingEvidence(captured.budgetPolicy) ===
					canonicalHostingEvidence(input.budgetPolicy) &&
				canonicalHostingEvidence(captured.entitlements) ===
					canonicalHostingEvidence([...input.entitlements].reverse()) &&
				body.allocations
					.map((a) => `${a.resourceName}:${a.definitionId}`)
					.join(",") ===
					selections.filter((s) => !s.endsWith(":refused")).join(",");
			observe("placement", {
				opened: true,
				selections,
				claims,
				expected: body.expectedMicros,
				reserved: body.reservedMicros,
				expires: body.validUntilMs,
				held,
				headroom: hostingBudgetHeadroom(input.budget),
				identity: [
					body.budgetId,
					body.tenantId,
					body.scopeId,
					body.periodId,
					body.policyRevision,
					body.ledgerSeq,
					body.currency,
				],
				pinned,
				duplicateBlocked,
				refusalsAtomic,
				hashValid:
					commitmentHash ===
					"sha256:" +
						createHash("sha256")
							.update(canonicalHostingEvidence(body))
							.digest("hex"),
			});
		} catch (error) {
			observe("placement", { error: String(error) });
		}
	},
	check: (_h, trace, expected) =>
		differs("placement", law, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "charge the second service to the full first allowance",
			law,
			history: { enumerated: 4 },
			corrupt: (trace) =>
				trace.map((e) => ({
					...e,
					value: { ...Object(e.value), reserved: 0 },
				})),
		},
	],
});

const snapshotLaw =
	"issued financial evidence and the planning pass are independent snapshots";
const aliases = [
	"submitted budget",
	"evaluated quote",
	"committed charge",
	"issued allocation",
	"issued budget",
	"issued quote",
] as const;
oracleProperty({
	id: "hosting-commitment-snapshots",
	owns: [
		"src/planner/hosting-budget.ts#createHostingPlanningPass",
		"src/planner/hosting-budget.ts#commit",
		"src/planner/hosting-budget.ts#commitment",
	],
	law: {
		statement:
			"Consumers may retain financial receipts and quotes across placements. A change to the caller's input or returned documents cannot revise the existing pass, its next resource charge, or a previously issued digest.",
		authority:
			"packages/cloud/README.md, pinned evidence and commitment digest; docs/design/hosting-budget-transitions.md, Financial planning",
		limits:
			"Two selected resources, a confirmed provider quote, one changed nested object, and replay against an independently created planning pass.",
	},
	histories: [...aliases],
	model: () => ({ same: true, first: 5, second: 6 }),
	driver(change, observe) {
		const input = evidence("full budget");
		const original = createHostingPlanningPass(input);
		const replay = createHostingPlanningPass(input);
		const target = definitions[0];
		if (!target) throw new Error("missing test provider");
		replay.commit("app", target);
		replay.commit("worker", target);
		const reference = replay.commitment();
		const evaluated = original.evaluate("app", target);
		if (!evaluated.ok) throw new Error("missing baseline quote");
		if (change === "submitted budget")
			Object.assign(input.budget, { capMicros: 0 });
		if (change === "evaluated quote")
			Object.assign(evaluated.quote, { rateMicros: 1000 });
		try {
			const admitted = original.commit("app", target);
			if (change === "committed charge")
				Object.assign(admitted.providerCharges[0] ?? {}, {
					reservedMicros: 99,
				});
			const interim = original.commitment();
			if (change === "issued allocation")
				Object.assign(interim.allocations[0] ?? {}, { resourceName: "worker" });
			if (change === "issued budget")
				Object.assign(interim.evidence.budget, { capMicros: 0 });
			if (change === "issued quote")
				Object.assign(interim.evidence.quotes[0] ?? {}, { rateMicros: 42 });
			const second = original.commit("worker", target);
			const result = original.commitment();
			observe("book", {
				same:
					result.commitmentHash === reference.commitmentHash &&
					canonicalHostingEvidence(result) ===
						canonicalHostingEvidence(reference),
				first: admitted.reservedMicros,
				second: second.reservedMicros,
			});
		} catch (error) {
			observe("book", { error: String(error) });
		}
	},
	check: (_h, trace, expected) =>
		differs("book", snapshotLaw, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "a returned budget rewrites the pinned evidence",
			law: snapshotLaw,
			history: { enumerated: 4 },
			corrupt: (trace) =>
				trace.map((entry) => ({
					...entry,
					value: { ...Object(entry.value), same: false },
				})),
		},
	],
});

const windowLaw =
	"each allocation authority must cover the whole planning horizon at the instant of admission";
const ledgerCases = [
	["first funded millisecond", true],
	["zero-duration horizon", false],
	["last covered horizon", true],
	["current observation", true],
	["no shared cost policy", true],
	["before payer window", false],
	["unfunded last millisecond", false],
	["missing ledger scope", false],
	["fractional ledger revision", false],
	["invalid ledger currency", false],
	["overflow in unused payer exposure", false],
] as const;
oracleProperty({
	id: "hosting-planning-ledger-window",
	owns: [
		"src/planner/hosting-budget.ts#validateBudget",
		"src/planner/hosting-budget.ts#checkPolicy",
		"src/planner/hosting-budget.ts#hostingBudgetExposure",
	],
	law: {
		statement:
			"A valid financial snapshot may cover the first instant or exact horizon boundary. The planning pass refuses missing financial identity, invalid ledger units and an unusable payer exposure even if the account has no selected quote.",
		authority: "docs/design/hosting-budget-transitions.md, Money and periods",
		limits:
			"A parent and two separately funded provider accounts, with one authoritative fact varied before planning.",
	},
	histories: ledgerCases.map(([change, valid]) => ({ change, valid })),
	label: ({ change }) => change,
	model: ({ valid }) => valid,
	driver({ change }, observe) {
		const input = evidence("full budget");
		const payer = input.providerBudgets.find(
			(b) => b.providerAccountId === "a",
		);
		if (!payer) throw new Error("missing payer fixture");
		switch (change) {
			case "zero-duration horizon":
				input.horizonEndMs = input.nowMs;
				break;
			case "first funded millisecond":
				payer.periodStartMs = input.nowMs;
				break;
			case "last covered horizon":
				payer.periodEndMs = input.horizonEndMs;
				break;
			case "current observation":
				payer.observedAtMs = input.nowMs;
				break;
			case "before payer window":
				payer.periodStartMs = input.nowMs + 1;
				break;
			case "unfunded last millisecond":
				payer.periodEndMs = input.horizonEndMs - 1;
				break;
			case "missing ledger scope":
				payer.scopeId = "";
				break;
			case "fractional ledger revision":
				payer.ledgerSeq = 0.5;
				break;
			case "invalid ledger currency":
				input.budget.currency = "usd";
				for (const budget of input.providerBudgets) budget.currency = "usd";
				break;
			case "overflow in unused payer exposure":
				payer.settledMicros = Number.MAX_SAFE_INTEGER;
				break;
		}
		const { budgetPolicy, ...financial } = input;
		const bare =
			change === "no shared cost policy" ||
			change === "invalid ledger currency" ||
			change === "overflow in unused payer exposure";
		try {
			const accepted = createHostingPlanningPass(
				bare
					? {
							...financial,
							entitlements: [],
							providerBudgets:
								change === "no shared cost policy"
									? []
									: financial.providerBudgets,
						}
					: { ...financial, budgetPolicy },
			);
			if (change === "no shared cost policy" && definitions[1])
				accepted.commit("app", definitions[1]);
			observe("authority", true);
		} catch {
			observe("authority", false);
		}
	},
	check: (_h, trace, expected) =>
		differs("authority", windowLaw, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "borrow one unsupported millisecond from the subsequent period",
			law: windowLaw,
			history: {
				enumerated: ledgerCases.findIndex(
					([change]) => change === "unfunded last millisecond",
				),
			},
			corrupt: (trace) => trace.map((e) => ({ ...e, value: true })),
		},
	],
});

const headroomLaw =
	"settled, committed, unresolved and protected money cannot invent available allowance";
const headroomCases = [
	{ cap: 10, buckets: [1, 2, 3, 4], allowed: 0 },
	{ cap: 12, buckets: [1, 2, 3, 4], allowed: 2 },
	{ cap: 9, buckets: [1, 2, 3, 4], allowed: 0 },
	{ cap: 10, buckets: [-1, 2, 3, 4], allowed: null },
	{ cap: 10.5, buckets: [1, 2, 3, 4], allowed: null },
	{ cap: -1, buckets: [0, 0, 0, 0], allowed: null },
	{ cap: 12, buckets: [Number.MAX_SAFE_INTEGER, 1, 0, 0], allowed: null },
] as const;
oracleProperty({
	id: "hosting-public-budget-headroom",
	owns: [
		"src/planner/hosting-budget.ts#hostingBudgetHeadroom",
		"src/planner/hosting-budget.ts#hostingBudgetExposure",
	],
	law: {
		statement:
			"Each monetary bucket and the cap are nonnegative whole micro-units. The exported headroom calculation clamps an actual overrun to zero, rejects an overlarge total, and refuses negative buckets even when an independent charge can mask the error.",
		authority: "docs/design/hosting-budget-transitions.md, Money and periods",
		limits:
			"One public parent or payer snapshot; no pricing, provider network, or budget mutation.",
	},
	histories: headroomCases.map((h) => ({ ...h })),
	model: (h) => h.allowed,
	driver(h, observe) {
		const [
			settledMicros,
			committedMicros,
			unresolvedMicros,
			recoveryReserveMicros,
		] = h.buckets;
		try {
			observe(
				"remaining",
				hostingBudgetHeadroom(
					create(HostingBudgetSnapshotSchema, {
						capMicros: h.cap,
						settledMicros,
						committedMicros,
						unresolvedMicros,
						recoveryReserveMicros,
					}),
				),
			);
		} catch {
			observe("remaining", null);
		}
	},
	check: (_h, trace, expected) =>
		differs("remaining", headroomLaw, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "offset a negative expenditure against another payer charge",
			law: headroomLaw,
			history: { enumerated: 3 },
			corrupt: (trace) => trace.map((e) => ({ ...e, value: 2 })),
		},
	],
});
