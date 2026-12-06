import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import {
	createTargetPricingInventory,
	quoteTargetPricing,
	targetPricingModel,
} from "@hobo/economics-pricing";
import { expect } from "vitest";
import {
	makeScenario,
	perUnitCharge,
	usage,
	workload,
} from "../../../pricing/test/fixtures.js";
import {
	BudgetEntitlementSchema,
	BudgetIdentitySchema,
	BudgetLedgerSnapshotSchema,
	BudgetProviderAccountSchema,
	createSqliteBudgetAdmissionAuthority,
	type GateDecision,
	HostingPolicyProofSchema,
	type HostingQuote,
	hostingQuoteDigest,
	IacTargetLiabilityEvidenceSchema,
	IacUnpricedPolicyProofSchema,
	IacUnpricedScopeProofSchema,
} from "../../src/index.js";

export const IAC_NOW = "2026-01-02T00:00:00Z";
export const IAC_END = "2026-01-31T23:59:59Z";
export const IAC_OBSERVED = "2026-01-01T00:00:00Z";
export const IAC_PLAN = `sha256:${"a".repeat(64)}`;

type SqliteAuthOptions = Parameters<
	typeof createSqliteBudgetAdmissionAuthority
>[0];

export function makeSha(ch: string): string {
	return `sha256:${ch.repeat(64)}`;
}

export function createTempTracker() {
	const dirs: string[] = [];
	const cleanup = () => {
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	};
	const mkDir = (prefix: string) => {
		const dir = mkdtempSync(join(tmpdir(), prefix));
		dirs.push(dir);
		return dir;
	};
	return { mkDir, cleanup };
}

export function makeDefaultBudgetIdentity(tenantId = "tenant-a") {
	return create(BudgetIdentitySchema, {
		tenantId,
		budgetId: "hosting",
		periodId: "2026-01",
		policyRevision: "r1",
	});
}

export function openIacAuthority(
	mkDir: (prefix: string) => string,
	opts: {
		prefix?: string;
		now?: () => string;
		limit?: number;
		settlementTrust?: boolean;
		accountIds?: readonly string[];
		entitlementIds?: readonly string[];
		tenantId?: string;
		unpricedScopeTrust?: SqliteAuthOptions["unpricedScopeTrust"];
	} = {},
) {
	const dir = mkDir(opts.prefix ?? "hobo-iac-budget-");
	const limit = opts.limit ?? 3_000_000;
	const tenantId = opts.tenantId ?? "tenant-a";
	const accountIds = opts.accountIds ?? ["account-a"];
	const entitlementIds = opts.entitlementIds ?? [];
	const nowFn = opts.now ?? (() => IAC_NOW);
	const snapshot = create(BudgetLedgerSnapshotSchema, {
		identity: makeDefaultBudgetIdentity(tenantId),
		limitMicros: limit,
		observedAt: IAC_OBSERVED,
		validUntil: IAC_END,
		providerAccounts: accountIds.map((providerAccountId) =>
			create(BudgetProviderAccountSchema, {
				providerAccountId,
				limitMicros: limit,
			}),
		),
		entitlements: entitlementIds.map((bucketId) =>
			create(BudgetEntitlementSchema, {
				bucketId,
				kind:
					bucketId === "commitment-a"
						? "commitment"
						: bucketId === "allowance-a"
							? "allowance"
							: "credit",
				unit: bucketId === "allowance-a" ? "minute" : "USD.micros",
				periodId: "2026-01",
				remainingUnits: 10_000_000,
				observedAt: IAC_OBSERVED,
				validUntil: IAC_END,
			}),
		),
	});
	const base = { path: join(dir, "budget.sqlite"), now: nowFn, snapshot };
	return opts.unpricedScopeTrust
		? createSqliteBudgetAdmissionAuthority({
				...base,
				unpricedScopeTrust: opts.unpricedScopeTrust,
			})
		: opts.settlementTrust !== false
			? createSqliteBudgetAdmissionAuthority({
					...base,
					iacPricedSettlementTrust: { verify: () => false },
				})
			: createSqliteBudgetAdmissionAuthority(base);
}

export function makePricedFixture() {
	const scenario = makeScenario({
		charges: [perUnitCharge("runtime", "minute", "0.25")],
		candidate: [workload("agreement-a", [usage("minute", "4", "minute")])],
	});
	const inventory = createTargetPricingInventory({
		targetId: "yard-a",
		tenantId: "tenant-a",
		planDigest: IAC_PLAN,
		complete: true,
		evidenceRef: "inventory:1",
		resources: [
			{
				resourceId: "resource-a",
				providerId: "sandbox",
				providerAccountRef: "account-a",
				productId: "sandbox",
			},
		],
	});
	const pricing = targetPricingModel({
		modelId: "terms",
		revision: "1",
		planDigest: IAC_PLAN,
		scenario,
		bindings: [{ resourceId: "resource-a", candidateIndex: 0 }],
	});
	const result = quoteTargetPricing(inventory, pricing);
	if (!result.ok) throw new Error(result.reason);
	const evidence = create(IacTargetLiabilityEvidenceSchema, {
		evidenceRef: "evidence:provider-bound",
		targetId: "yard-a",
		tenantId: "tenant-a",
		planDigest: IAC_PLAN,
		inventoryHash: result.inventoryHash,
		modelHash: result.modelHash,
		quoteHash: result.quote.quoteHash,
		maximumMicrosExact: 1_500_000n,
		observedAt: IAC_OBSERVED,
		validUntil: IAC_END,
		providerAccounts: [
			{ providerAccountId: "account-a", liabilityMicros: 1_500_000 },
		],
	});
	return { inventory, pricing, evidence };
}

export function toFinancialPlan(
	inventory: ReturnType<typeof createTargetPricingInventory>,
) {
	return {
		targetId: inventory.targetId,
		tenantId: inventory.tenantId,
		planDigest: inventory.planDigest,
		operation: inventory.operation,
		evidenceRef: inventory.evidenceRef,
		resources: inventory.resources,
	};
}

export function makeAllowDependencies(
	ledger: ReturnType<typeof openIacAuthority>,
	nowFn: () => string = () => IAC_NOW,
) {
	return {
		authority: ledger,
		now: nowFn,
		verifyLiability: async () => true,
		authorize: async (input: {
			requestDigest: string;
			quote: HostingQuote;
			identity: {
				tenantId: string;
				budgetId: string;
				periodId: string;
				policyRevision: string;
			};
		}) => {
			const gate: GateDecision = { effect: "allow", reasons: [], events: [] };
			return {
				gate,
				proof: create(HostingPolicyProofSchema, {
					requestDigest: input.requestDigest,
					quoteId: input.quote.quoteId,
					quoteDigest: hostingQuoteDigest(input.quote),
					identity: input.identity,
					effect: "allow",
					policyHash: "sha256:policy",
					evidenceRef: "policy:1",
					obligationsSatisfied: true,
				}),
			};
		},
	};
}

export function makeUnpricedProofs(
	requestDigest: string,
	inventoryHash: string,
	identity = makeDefaultBudgetIdentity("tenant"),
	account = "account",
	signature = "scope-signature",
) {
	return {
		policyProof: create(IacUnpricedPolicyProofSchema, {
			requestDigest,
			inventoryHash,
			identity,
			policyHash: "policy:1",
			effect: "allow",
			evidenceRef: "unpriced-approval:1",
			obligationsSatisfied: true,
			observedAt: IAC_OBSERVED,
			validUntil: IAC_END,
		}),
		scopeProof: create(IacUnpricedScopeProofSchema, {
			identity,
			providerAccountIds: [account],
			authorityRef: "scope-authority",
			evidenceRef: "exclusive:1",
			ownershipEpoch: "epoch:1",
			observedAt: IAC_OBSERVED,
			exclusiveUntilSettled: true,
			noSharedEntitlements: true,
			signature,
		}),
	};
}

export function expectDeniedUnreserved(
	actual: { status: string },
	code: string,
	ledger: ReturnType<typeof openIacAuthority>,
	now = IAC_NOW,
) {
	expect(actual).toMatchObject({
		status: "denied",
		code,
		budget: { reservation: "not-created" },
	});
	expect(ledger.read(now).reservedMicros).toBe(0);
}

export function hostileProxy<T extends object>(
	value: T,
	onTrap: () => void,
): T {
	const trap = () => {
		onTrap();
		throw new Error("trap");
	};
	return new Proxy(value, {
		get: trap,
		getOwnPropertyDescriptor: trap,
		getPrototypeOf: trap,
		ownKeys: trap,
		apply: trap,
	});
}

export async function withIacLedger<T>(
	opts: Parameters<typeof openIacAuthority>[1],
	fn: (
		ledger: ReturnType<typeof openIacAuthority>,
		deps: ReturnType<typeof makeAllowDependencies>,
	) => Promise<T>,
): Promise<T> {
	const { mkDir, cleanup } = createTempTracker();
	const ledger = openIacAuthority(mkDir, opts);
	try {
		return await fn(ledger, makeAllowDependencies(ledger));
	} finally {
		ledger.close();
		cleanup();
	}
}
