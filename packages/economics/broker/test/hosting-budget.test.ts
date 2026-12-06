import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clone, create } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import {
	type BudgetAuthorityEvent,
	BudgetAuthorityEventSchema,
	BudgetEntitlementSchema,
	type BudgetLedgerSnapshot,
	BudgetLedgerSnapshotSchema,
	BudgetProviderAccountSchema,
	buildDeploymentRequestFromParts,
	contentHashOf,
	createBudgetAdmissionAuthority,
	createLocalHostCatalog,
	createMeteredBillingPlane,
	createSqliteBudgetAdmissionAuthority,
	EntitlementClaimSchema,
	HostingPolicyProofSchema,
	HostingQuoteSchema,
	LOCAL_HOST_PROVIDER_ID,
	localYardInstance,
	ProviderAccountExposureSchema,
	resolveBindleDeployment,
	YARD_EVENTS,
	type YardFirstPlacementDeps,
	yardEvent,
} from "../src/index.js";
import { placementYard } from "./support/placement-yard.js";
import { bindTestYardWork } from "./yard-hosting-fixtures.js";

const NOW = "2026-10-29T12:00:00Z";
const allowHosting: NonNullable<YardFirstPlacementDeps["authorizeHosting"]> = (
	input,
) => ({
	gate: { effect: "allow", reasons: [], events: [] },
	proof: create(HostingPolicyProofSchema, {
		requestDigest: input.requestDigest,
		quoteId: input.quote.quoteId,
		quoteDigest: input.quoteDigest,
		identity: input.identity,
		effect: "allow",
		policyHash: "sha256:approved-policy",
		evidenceRef: "gatekeeper:decision",
		obligationsSatisfied: true,
	}),
});
function snapshot(limitMicros = 100): BudgetLedgerSnapshot {
	return create(BudgetLedgerSnapshotSchema, {
		identity: {
			tenantId: "tenant",
			budgetId: "hosting",
			periodId: "2026-10",
			policyRevision: "r1",
		},
		seq: 0,
		limitMicros,
		spentMicros: 0,
		reservedMicros: 0,
		observedAt: "2026-10-29T00:00:00Z",
		validUntil: "2026-11-01T00:00:00Z",
	});
}
function quote(id = "q1", expected = 40, bound = 60) {
	return create(HostingQuoteSchema, {
		quoteId: id,
		yardId: "yard:a",
		providerId: "aws",
		ownerTenantId: "tenant",
		currency: "USD",
		totalMicros: expected,
		liabilityBoundMicros: bound,
		components: [{ name: "execution-and-egress", costMicros: expected }],
		requestDigest: "request-digest",
		observedAt: "2026-10-29T00:00:00Z",
		validUntil: "2026-11-01T00:00:00Z",
	});
}
function input(
	authority: ReturnType<typeof createBudgetAdmissionAuthority>,
	id = "first",
	q = quote(),
) {
	const current = authority.read(NOW);
	if (!current.identity) throw new Error("fixture identity missing");
	return {
		reservationId: id,
		requestDigest: q.requestDigest,
		quote: q,
		identity: current.identity,
		expectedSeq: current.seq,
		now: NOW,
	};
}

describe("shared financial admission", () => {
	it("adopts execution claim once, replays/validates journal invariants, and protects watermarks/overruns", () => {
		const authority = createBudgetAdmissionAuthority({ snapshot: snapshot() });
		const q = quote();
		q.financialPlanHash = "financial-plan";
		authority.reserve(input(authority, "first", q));
		const cmd = {
			reservationId: "first",
			requestDigest: q.requestDigest,
			executionDigest: "execution-a",
		};
		expect(authority.claimExecution(cmd).financialPlanHash).toBe(
			"financial-plan",
		);
		const seq = authority.read(NOW).seq;
		expect(authority.claimExecution(cmd).executionDigest).toBe("execution-a");
		expect(authority.read(NOW)).toMatchObject({ seq, reservedMicros: 60 });
		expect(() =>
			authority.claimExecution({ ...cmd, executionDigest: "execution-b" }),
		).toThrow("another execution");
		expect(() =>
			authority.claimExecution({ ...cmd, requestDigest: "foreign" }),
		).toThrow("exact live");
		authority.settle("first", 20, {
			usageEvidenceRef: "usage",
			sourceStoppedEvidenceRef: "stopped",
		});
		expect(() => authority.claimExecution(cmd)).toThrow("exact live");

		const journal: BudgetAuthorityEvent[] = [];
		const jAuth = createBudgetAdmissionAuthority({
			snapshot: snapshot(),
			commit: (e) => journal.push(e),
		});
		jAuth.reserve(input(jAuth));
		jAuth.uncertain("first");
		const reopened = createBudgetAdmissionAuthority({
			snapshot: snapshot(),
			priorEvents: journal,
		});
		expect([
			reopened.lookup("first")?.status,
			reopened.read(NOW).reservedMicros,
		]).toEqual(["uncertain", 60]);
		const firstEvent = journal[0];
		if (!firstEvent) throw new Error("fixture journal missing");
		const must = <T>(v: T | undefined): T => {
			if (v === undefined) throw new Error("unexpected undefined");
			return v;
		};
		for (const [err, mutate] of [
			[
				"ownership mismatch",
				(e: BudgetAuthorityEvent) => {
					must(must(e.snapshot).identity).tenantId = "another-tenant";
				},
			],
			[
				"duplicate journal",
				(e: BudgetAuthorityEvent) => {
					e.reservations.push(must(e.reservations[0]));
				},
			],
			[
				"exposure mismatch",
				(e: BudgetAuthorityEvent) => {
					must(e.snapshot).reservedMicros = 0;
				},
			],
		] as const) {
			const copy = clone(BudgetAuthorityEventSchema, firstEvent);
			mutate(copy);
			expect(() =>
				createBudgetAdmissionAuthority({
					snapshot: snapshot(),
					priorEvents: [copy],
				}),
			).toThrow(err);
		}
		const reassigned = snapshot();
		if (!reassigned.identity) throw new Error("missing identity");
		reassigned.identity.budgetId = "unrelated";
		expect(() =>
			createBudgetAdmissionAuthority({ snapshot: snapshot() }).configure(
				reassigned,
				0,
				NOW,
			),
		).toThrow("ownership");

		const zeroBudget = createBudgetAdmissionAuthority({
			snapshot: snapshot(0),
		});
		expect(() => zeroBudget.reserve(input(zeroBudget))).toThrow(
			"budget exhausted",
		);
		for (const bad of [
			":memory:",
			"file::memory:?cache=shared",
			"file:budget-memory?mode=memory&cache=shared",
			"",
		]) {
			expect(() =>
				createSqliteBudgetAdmissionAuthority({
					path: bad,
					snapshot: snapshot(),
				}).close(),
			).toThrow();
		}
		const missing = quote();
		missing.liabilityBoundMicros = undefined;
		const unbounded = createBudgetAdmissionAuthority({ snapshot: snapshot() });
		expect(() =>
			unbounded.reserve(input(unbounded, "estimate", missing)),
		).toThrow("liability bound");
		const funded = createBudgetAdmissionAuthority({ snapshot: snapshot() });
		funded.reserve(input(funded));
		const changed = quote();
		changed.yardId = "yard:b";
		expect(() => funded.reserve(input(funded, "first", changed))).toThrow(
			"replay differs",
		);

		const overrun = createBudgetAdmissionAuthority({ snapshot: snapshot() });
		overrun.reserve(input(overrun));
		overrun.settle("first", 120, {
			usageEvidenceRef: "usage:120",
			sourceStoppedEvidenceRef: "retired",
		});
		expect(overrun.read(NOW).spentMicros).toBe(120);
		expect(() => overrun.reserve(input(overrun, "second"))).toThrow(
			"budget exhausted",
		);

		const base = snapshot();
		base.providerAccounts = [
			create(BudgetProviderAccountSchema, {
				providerAccountId: "payer",
				limitMicros: 100,
				spentMicros: 40,
			}),
		];
		const a1 = createBudgetAdmissionAuthority({ snapshot: base });
		const free = quote("free", 0, 0);
		free.providerAccounts = [
			create(ProviderAccountExposureSchema, {
				providerAccountId: "payer",
				liabilityMicros: 0,
			}),
		];
		a1.reserve(input(a1, "free-hold", free));
		const period = snapshot();
		if (!period.identity) throw new Error("missing identity");
		period.identity.periodId = "2026-11";
		expect(() => a1.configure(period, a1.read(NOW).seq, NOW)).toThrow(
			"outstanding or uncertain",
		);
		a1.release("free-hold", true, "never-dispatched");
		const erased = snapshot();
		if (!erased.identity) throw new Error("missing identity");
		erased.identity.policyRevision = "r2";
		expect(() => a1.configure(erased, a1.read(NOW).seq, NOW)).toThrow(
			"spent provider-account",
		);
		expect(a1.read(NOW).providerAccounts[0]?.spentMicros).toBe(40);
		const a2 = createBudgetAdmissionAuthority({ snapshot: snapshot() });
		a2.reserve(input(a2));
		const revised = snapshot(10);
		if (!revised.identity) throw new Error("missing identity");
		revised.identity.policyRevision = "r2";
		a2.configure(revised, 1, NOW);
		expect(a2.read(NOW)).toMatchObject({ limitMicros: 10, reservedMicros: 60 });
		expect(() => a2.reserve(input(a2, "first"))).toThrow("superseded");
	});

	it("serializes SQLite connections and isolates distinct entitlement kinds sharing a bucket", () => {
		const directory = mkdtempSync(join(tmpdir(), "hobo-budget-authority-"));
		const path = join(directory, "budget.sqlite");
		const open = () =>
			createSqliteBudgetAdmissionAuthority({
				path,
				snapshot: snapshot(),
				now: () => NOW,
			});
		const [first, second] = [open(), open()];
		try {
			const stale = input(second, "second");
			first.reserve(input(first));
			expect(() => second.reserve(stale)).toThrow("sequence conflict");
			expect(() => second.reserve(input(second, "second"))).toThrow(
				"budget exhausted",
			);
			first.uncertain("first");
			const reopened = open();
			try {
				expect(reopened.lookup("first")?.status).toBe("uncertain");
				expect(reopened.read(NOW).reservedMicros).toBe(60);
				expect(() => reopened.reserve(input(reopened, "second"))).toThrow(
					"budget exhausted",
				);
			} finally {
				reopened.close();
			}
		} finally {
			first.close();
			second.close();
			rmSync(directory, { recursive: true, force: true });
		}

		const sharedInit = snapshot(0);
		sharedInit.entitlements = (["credit", "commitment"] as const).map((kind) =>
			create(BudgetEntitlementSchema, {
				bucketId: "shared",
				kind,
				unit: "USD.micros",
				periodId: "2026-10",
				remainingUnits: 100,
				observedAt: "2026-10-29T00:00:00Z",
				validUntil: "2026-11-01T00:00:00Z",
			}),
		);
		const claim = (kind: "credit" | "commitment", units: number) =>
			create(EntitlementClaimSchema, {
				bucketId: "shared",
				kind,
				unit: "USD.micros",
				units,
			});
		const journal: BudgetAuthorityEvent[] = [];
		const a2 = createBudgetAdmissionAuthority({
			snapshot: sharedInit,
			commit: (e) => journal.push(e),
		});
		const shared = quote("shared", 0, 0);
		shared.entitlementClaims = [claim("credit", 60), claim("commitment", 40)];
		a2.reserve(input(a2, "shared", shared));
		const excess = quote("excess", 0, 0);
		excess.entitlementClaims = [claim("credit", 50)];
		expect(() => a2.reserve(input(a2, "excess", excess))).toThrow(
			"entitlement exhausted",
		);
		expect(() =>
			a2.settle("shared", 0, {
				usageEvidenceRef: "meter",
				sourceStoppedEvidenceRef: "retired",
				entitlementClaims: [claim("credit", 30), claim("credit", 20)],
			}),
		).toThrow("complete account and entitlement");
		a2.settle("shared", 0, {
			usageEvidenceRef: "meter",
			sourceStoppedEvidenceRef: "retired",
			entitlementClaims: [claim("credit", 30), claim("commitment", 20)],
		});
		for (const view of [
			a2,
			createBudgetAdmissionAuthority({
				snapshot: sharedInit,
				priorEvents: journal,
			}),
		]) {
			expect(view.read(NOW).entitlements).toMatchObject([
				{ kind: "credit", remainingUnits: 70, reservedUnits: 0 },
				{ kind: "commitment", remainingUnits: 80, reservedUnits: 0 },
			]);
		}
	});

	it("enforces provider-account ceilings and protects recovery reserves from callers", () => {
		const initial = snapshot(1000);
		initial.providerAccounts = [
			create(BudgetProviderAccountSchema, {
				providerAccountId: "aws-account",
				limitMicros: 70,
			}),
		];
		const a1 = createBudgetAdmissionAuthority({ snapshot: initial });
		const scoped = quote("scoped", 30, 40);
		scoped.providerAccounts = [
			create(ProviderAccountExposureSchema, {
				providerAccountId: "aws-account",
				liabilityMicros: 40,
			}),
		];
		a1.reserve(input(a1, "a", scoped));
		expect(() => a1.reserve(input(a1, "b", scoped))).toThrow(
			"provider-account budget",
		);
		expect(() => a1.reserve(input(a1, "unscoped", quote()))).toThrow(
			"exposure evidence required",
		);
		expect(a1.read(NOW).reservedMicros).toBe(40);
		a1.settle("a", 20, {
			usageEvidenceRef: "usage",
			sourceStoppedEvidenceRef: "stopped",
			providerAccounts: [
				create(ProviderAccountExposureSchema, {
					providerAccountId: "aws-account",
					liabilityMicros: 20,
				}),
			],
		});
		expect(a1.read(NOW).providerAccounts[0]).toMatchObject({
			spentMicros: 20,
			reservedMicros: 0,
		});

		const guarded = snapshot(100);
		guarded.unresolvedMicros = 30;
		guarded.recoveryReserveMicros = 30;
		const a2 = createBudgetAdmissionAuthority({ snapshot: guarded });
		expect(() => a2.reserve(input(a2))).toThrow("budget exhausted");
		const next = snapshot(100);
		next.recoveryReserveMicros = 30;
		expect(() => a2.configure(next, 0, NOW)).toThrow("requires evidence");
		a2.configure(next, 0, NOW, {
			liabilityResolutionEvidenceRef: "provider:no-charge-confirmed",
		});
		expect(a2.reserve(input(a2)).reservedMicros).toBe(60);
	});
});

describe("Yard-first economic gate & live metered authorization", () => {
	it("selects affordable whole-request quote, pins admission, declines remote seed, and checks metered headroom/zero flags", async () => {
		const directory = mkdtempSync(join(tmpdir(), "hobo-yard-budget-"));
		const authority = createSqliteBudgetAdmissionAuthority({
			path: join(directory, "budget.sqlite"),
			snapshot: snapshot(100),
			now: () => NOW,
		});
		try {
			const request = buildDeploymentRequestFromParts({
				bindleName: "shop",
				ownerTenantId: "tenant",
				yard: placementYard("local", LOCAL_HOST_PROVIDER_ID),
				selectionMode: "compatible-or-generate",
				resources: [
					{ resourceId: "api", port: "hobo:http-service", features: [] },
				],
			});
			const [a, b] = ["yard:a", "yard:b"].map((yardId) =>
				localYardInstance({
					yardId,
					ownerTenantId: "tenant",
					providerId: LOCAL_HOST_PROVIDER_ID,
				}),
			);
			const quotes = [quote("expensive", 80, 110), quote("affordable", 30, 40)];
			quotes.forEach((q, idx) => {
				q.yardId = idx === 0 ? "yard:a" : "yard:b";
				q.providerId = LOCAL_HOST_PROVIDER_ID;
				q.requestDigest = contentHashOf(request);
				bindTestYardWork(q, request, "broker", createLocalHostCatalog());
			});
			const deps = {
				brokerId: "broker",
				catalog: createLocalHostCatalog(),
				seedLocalYard: false,
				priorEvents: [a, b].flatMap((yard) => [
					yardEvent(YARD_EVENTS.Registered, { yard }),
					yardEvent(YARD_EVENTS.Ready, { yardId: yard.yardId }),
				]),
				hostingBudget: { authority, quotes, now: () => NOW },
			};
			expect((await resolveBindleDeployment(request, deps)).outcome).toBe(
				"rejected",
			);
			expect(authority.read(NOW).reservedMicros).toBe(0);
			const result = await resolveBindleDeployment(request, {
				...deps,
				authorizeHosting: allowHosting,
			});
			expect(result.outcome).toBe("resolved");
			expect(result.receipt?.selectedYardId).toBe("yard:b");
			expect(result.receipt?.budgetReservation?.reservedMicros).toBe(40);
			expect(authority.read(NOW).reservedMicros).toBe(40);
			expect(
				result.placements.every((p) => p.providerId === LOCAL_HOST_PROVIDER_ID),
			).toBe(true);
			const blocked = await resolveBindleDeployment(
				{ ...request, requestId: "another" },
				{
					...deps,
					priorEvents: result.events,
					hostingBudget: { authority, quotes: [], now: () => NOW },
				},
			);
			expect([blocked.outcome, blocked.receipt]).toEqual([
				"rejected",
				undefined,
			]);
		} finally {
			authority.close();
			rmSync(directory, { recursive: true, force: true });
		}
		const remoteOnly = await resolveBindleDeployment(
			buildDeploymentRequestFromParts({
				bindleName: "shop",
				yard: placementYard("local", "aws", []),
				selectionMode: "compatible-or-generate",
				allowGeneration: false,
				resources: [],
			}),
			{ brokerId: "broker", catalog: createLocalHostCatalog() },
		);
		expect([
			remoteOnly.outcome,
			Object.keys(remoteOnly.foldState.yards),
		]).toEqual(["rejected", []]);

		const billing = {
			quota: "deploy",
			quotaUsed: 0,
			quotaLimit: 100,
			budgetUsd: 100,
			spendCapUsd: 100,
		};
		let rows: { type: string; data: { costUsd?: number } }[] = [
			{ type: "meter.UsageRecorded", data: {} },
		];
		const p1 = createMeteredBillingPlane(() => rows);
		expect(
			p1.authorize({ requestId: "unknown", spendEstimateUsd: 1, billing }).ok,
		).toBe(false);
		rows = [{ type: "meter.UsageRecorded", data: { costUsd: 50 } }];
		expect(
			p1.authorize({ requestId: "known", spendEstimateUsd: 1, billing }).ok,
		).toBe(true);
		rows = [];
		expect(
			p1.authorize({ requestId: "regressed", spendEstimateUsd: 1, billing }).ok,
		).toBe(false);

		const holdRows = [{ type: "meter.UsageRecorded", data: { costUsd: 30 } }];
		const p2 = createMeteredBillingPlane(() => holdRows);
		expect(
			p2.authorize({ requestId: "a", spendEstimateUsd: 50, billing }).ok,
		).toBe(true);
		expect(
			p2.authorize({ requestId: "b", spendEstimateUsd: 50, billing }).ok,
		).toBe(false);
		holdRows.push({ type: "meter.UsageRecorded", data: { costUsd: 25 } });
		expect(
			p2.authorize({ requestId: "c", spendEstimateUsd: 1, billing }).ok,
		).toBe(false);

		const p3 = createMeteredBillingPlane([]);
		const zero = { ...billing, quotaLimit: 1, budgetUsd: 0, spendCapUsd: 0 };
		expect(
			p3.authorize({ requestId: "a", spendEstimateUsd: 1, billing: zero }).ok,
		).toBe(false);
		expect(
			p3.authorize({
				requestId: "b",
				spendEstimateUsd: 1,
				billing: { ...zero, budgetUnlimited: true, spendCapUnlimited: true },
			}).ok,
		).toBe(true);
	});
});
