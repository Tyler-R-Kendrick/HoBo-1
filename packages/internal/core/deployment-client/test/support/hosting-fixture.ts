import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { parseManifest } from "@hobo/bindles";
import {
	createInProcessCredentialBroker,
	createInProcessExecutor,
	type PlanBindingAuthority,
	type SharedHostingBudgetAuthority,
} from "@hobo/control-plane";
import { createInMemoryActorHost } from "@hobo/data-cqrs";
import {
	BudgetIdentitySchema,
	BudgetLedgerSnapshotSchema,
	createSqliteBudgetAdmissionAuthority,
	HostingQuoteSchema,
} from "@hobo/economics-broker";
import {
	createManualClock,
	createRuntimeLocalEventStore,
} from "@hobo/runtime-local";
import type { YardRuntime, YardSession } from "../../src/index.js";

export const manifest = parseManifest({
	schema: "hobo.manifest/v1",
	componentHost: { kind: "wasm", version: "1" },
	resources: {
		app: {
			type: "component.v1",
			image: "oci://example/app",
			runtime: "wasm",
			exports: ["wasi:http/incoming-handler"],
		},
	},
});
export const session: YardSession = {
	tenant: "tenant",
	principal: { kind: "user", id: "operator" },
	token: "fixture",
	issuedAt: new Date(1000).toISOString(),
};
export const unreachedAuthorityFields: Pick<
	PlanBindingAuthority,
	"profiles" | "policy"
> = {
	profiles: {
		digest: "sha256:no-capability-profiles",
		get: () => undefined,
		require: () => {
			throw new Error("no fixture path registers capability profiles");
		},
		has: () => false,
		list: () => [],
		closureOf: () => [],
		satisfies: () => false,
		guaranteeKeys: () => [],
	},
	policy: {
		minimumProviderClass: "verified-emerging",
		creatorAuthorityAfterClaim: "must-be-rotatable",
		maximumClaimActions: 2,
		maximumEvidenceAgeMs: 30 * 24 * 60 * 60 * 1000,
		requireExportProfile: false,
		allowSponsor: true,
		allowPack: true,
		allowBridge: true,
		sponsorBudgetMinorUnits: 0,
	},
};
export function hostingFixture(amount = 10) {
	const dataDir = mkdtempSync(join(tmpdir(), "cli-hosting-budget-"));
	const store = createRuntimeLocalEventStore({
		dataDir,
		clock: createManualClock(),
	});
	const clock = new Date(1000).toISOString();
	const validity = new Date(3000).toISOString();
	const identity = create(BudgetIdentitySchema, {
		tenantId: session.tenant,
		budgetId: "hosting",
		periodId: "period",
		policyRevision: "r1",
	});
	const ledger = createSqliteBudgetAdmissionAuthority({
		path: join(dataDir, "funds.sqlite"),
		now: () => clock,
		snapshot: create(BudgetLedgerSnapshotSchema, {
			identity,
			limitMicros: 100,
			observedAt: clock,
			validUntil: validity,
		}),
	});
	let directWrites = 0,
		reservations = 0,
		supervised = 0,
		teardowns = 0;
	const authority: SharedHostingBudgetAuthority = {
		persistence: "durable-cas",
		resolve: async () => ({
			nowMs: 1000,
			horizonEndMs: 2000,
			maxObservationAgeMs: 1000,
			budget: {
				tenantId: "tenant",
				budgetId: "hosting",
				scopeId: "camp",
				periodId: "period",
				policyRevision: "r1",
				ledgerSeq: 0,
				currency: "USD",
				periodStartMs: 0,
				periodEndMs: 3000,
				capMicros: 100,
				settledMicros: 0,
				committedMicros: 0,
				unresolvedMicros: 0,
				recoveryReserveMicros: 0,
				observedAtMs: 1000,
				validUntilMs: 3000,
				providerAccountId: "",
			},
			quotes: [
				{
					id: "quote",
					resourceName: "app",
					definitionId: "host",
					providerId: "host",
					providerAccountId: "account",
					currency: "USD",
					rateMicros: amount,
					billingUnit: "request",
					billingPeriodMs: 0,
					source: "https://example.test/quote",
					observedAtMs: 1000,
					validUntilMs: 3000,
					liabilityEndsAtMs: 2000,
					entitlementId: "",
					minimumQuantity: 0,
					roundUpQuantity: false,
				},
			],
			usages: [
				{
					resourceName: "app",
					unit: "request",
					expectedQuantity: 1,
					boundedQuantity: 1,
				},
			],
			entitlements: [],
			providerBudgets: [],
		}),
		reserve: async (request) => {
			const bound = request.commitment.reservedMicros;
			ledger.reserve({
				reservationId: request.reservationId,
				requestDigest: request.planHash,
				identity,
				expectedSeq: ledger.read(clock).seq,
				now: clock,
				quote: create(HostingQuoteSchema, {
					quoteId: "quote",
					yardId: "yard",
					providerId: "host",
					ownerTenantId: session.tenant,
					requestDigest: request.planHash,
					currency: "USD",
					totalMicros: bound,
					liabilityBoundMicros: bound,
					components: [{ name: "usage", costMicros: bound }],
					observedAt: clock,
					validUntil: validity,
				}),
			});
			reservations++;
			return { ok: true, reservationId: request.reservationId };
		},
		lookup: async ({ reservationId }) => {
			const row = ledger.lookup(reservationId);
			if (
				row &&
				(row.status === "held" ||
					row.status === "uncertain" ||
					row.status === "settled")
			)
				return { status: row.status, reservedMicros: row.reservedMicros };
			return { status: "missing", reservedMicros: 0 };
		},
		claimExecution: async () => ({ ok: true }),
		uncertain: async () => {},
		settle: async () => ({ ok: true }),
	};
	const runtime: YardRuntime = {
		deployment: { kind: "cloud" },
		store,
		actorHost: createInMemoryActorHost(),
		broker: createInProcessCredentialBroker(),
		executor: createInProcessExecutor({
			iac: {
				id: "cloud-test",
				preview: async () => ({ changes: 1, summary: "cloud-preview" }),
				apply: async () => {
					directWrites++;
					return {};
				},
				destroy: async () => {
					directWrites++;
				},
				refresh: async () => ({ drift: false, observed: {} }),
			},
		}),
		registry: {
			catalogHash: "sha256:fixture",
			providers: () => ["host"],
			definitions: () => [
				{
					id: "host",
					providerId: "host",
					port: "compute",
					features: ["http"],
					regions: ["us"],
					specificity: 1,
					priority: 0,
					cost: { sku: "host", unit: "request", marginalPrice: "0.00001" },
					satisfies: () => ({ kind: "full" }),
				},
			],
		},
		hostingPlanBinding: async () => ({
			yard: { yardId: "yard", providerId: "host", bindings: [] },
			definitions: [],
			...unreachedAuthorityFields,
			nowMs: 1000,
			requirements: {},
		}),
		hostingBudgetAuthority: authority,
		defaultHostingBudgetId: "hosting",
		hostingBudgetRequired: true,
		hostingExecution: {
			up: async ({ admission }) => {
				supervised++;
				return {
					status: "waiting",
					deploymentId: admission.deploymentId,
					planHash: admission.planHash,
					plan: admission.plan,
					provisioned: [],
					progress: [],
				};
			},
			down: async ({ deploymentId }) => {
				teardowns++;
				return {
					status: "needs-human",
					deploymentId,
					destroyed: [],
					progress: [],
				};
			},
		},
	};
	return {
		runtime,
		ledger,
		store,
		close: () => {
			store.close();
			ledger.close();
			rmSync(dataDir, { recursive: true, force: true });
		},
		counts: () => ({ directWrites, reservations, supervised, teardowns }),
	};
}
