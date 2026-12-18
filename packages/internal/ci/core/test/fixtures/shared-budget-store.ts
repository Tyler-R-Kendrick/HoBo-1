import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import {
	BudgetLedgerSnapshotSchema,
	createSqliteBudgetAdmissionAuthority,
	HostingQuoteSchema,
} from "@hobo/economics-broker";
import {
	AccountSchema,
	ConfigurationSchema,
	type Lease,
	OfferSchema,
} from "../../src/_generated/ci_pb.js";
import { parsePipeline } from "../../src/execution.js";
import { ciPayerId } from "../../src/provider-account.js";
import {
	ciFinancialPlanHash,
	ciRequestDigest,
	ciReservationId,
} from "../../src/shared-budget.js";

export const NOW = "2026-10-30T12:00:00Z";
export const UNTIL = "2026-10-31T00:00:00Z";
export function createBudgetStoreFixture(
	cleanup: (() => void)[],
	enforcement: "strict" | "conservative" = "conservative",
) {
	const directory = mkdtempSync(join(tmpdir(), "hobo-ci-store-parent-"));
	cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
	const parent = createSqliteBudgetAdmissionAuthority({
		path: join(directory, "parent.sqlite"),
		now: () => NOW,
		snapshot: create(BudgetLedgerSnapshotSchema, {
			identity: {
				tenantId: "tenant",
				budgetId: "shared",
				periodId: "p1",
				policyRevision: "r1",
			},
			limitMicros: 300,
			observedAt: NOW,
			validUntil: UNTIL,
			providerAccounts: [
				{ providerAccountId: "github:owned", limitMicros: 300 },
				{ providerAccountId: "github:owned-b", limitMicros: 300 },
				{ providerAccountId: "hobo-box-worker:owned", limitMicros: 300 },
			],
		}),
	});
	cleanup.push(() => parent.close());
	const account = create(AccountSchema, {
		id: "ci",
		budgetMicros: 300,
		maxRuntimeMinutes: 1,
		startupMinutes: 1,
		budgetPolicy: {
			schemaVersion: "hobo.budget-policy/v1",
			tenantId: "tenant",
			budgetId: "shared",
			periodId: "p1",
			revision: "r1",
			workloads: ["hosting", "ci"],
			currency: "USD",
			limitMicros: 300,
			objective: "min-cost",
			enforcement,
			periodKind: "manual",
			constraints: [
				{ key: "work.concurrent", workload: "ci", unit: "count", maximum: 10 },
				{ key: "ci.attempts", workload: "ci", unit: "count", maximum: 3 },
				{
					key: "ci.queue.duration",
					workload: "ci",
					unit: "ms",
					maximum: 60000,
				},
				{ key: "work.duration", workload: "ci", unit: "ms", maximum: 120000 },
			],
		},
		offers: [
			create(OfferSchema, {
				id: "native",
				provider: "github",
				providerAccountId: "owned",
				budgetMicros: 300,
				priceMicrosPerMinute: 100,
				concurrency: 10,
				enabled: true,
				backend: "gh-actions",
				bridgeAcknowledged: true,
				runsOn: "ubuntu-24.04",
				observedAt: NOW,
				validUntil: UNTIL,
				sourceUrl: "https://example.test/usage",
			}),
		],
	});
	const config = create(ConfigurationSchema, { accounts: [account] });
	const pipeline = parsePipeline(
		JSON.stringify({
			id: "build",
			accountId: "ci",
			timeoutSeconds: 30,
			steps: [{ id: "test", argv: ["true"] }],
		}),
	);
	return { directory, parent, account, config, pipeline };
}
export function quoteLease(lease: Lease) {
	return create(HostingQuoteSchema, {
		quoteId: `quote:${ciReservationId(lease)}`,
		yardId: `ci:${lease.accountId}`,
		providerId: lease.provider,
		ownerTenantId: lease.budgetTenantId,
		currency: "USD",
		totalMicros: lease.reservedPaidMicros,
		liabilityBoundMicros: lease.reservedPaidMicros,
		observedAt: NOW,
		validUntil: UNTIL,
		components: [
			{ name: "full-native-exposure", costMicros: lease.reservedPaidMicros },
		],
		requestDigest: ciRequestDigest(lease),
		financialPlanHash: ciFinancialPlanHash(lease),
		providerAccounts: [
			{
				providerAccountId: ciPayerId(lease),
				liabilityMicros: lease.reservedPaidMicros,
			},
		],
	});
}
