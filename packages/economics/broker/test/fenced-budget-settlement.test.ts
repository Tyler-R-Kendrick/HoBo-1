import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clone, create, toJsonString } from "@bufbuild/protobuf";
import { canonicalFenceOperationReceipt } from "@hobo/data-core";
import { stableHash } from "@hobo/economics-pricing";
import fc from "fast-check";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import {
	BudgetFenceSettlementGuardSchema,
	IacPricingPinSchema,
} from "../src/_generated/yard_placement_pb.js";
import {
	BudgetAuthorityEventSchema,
	BudgetLedgerSnapshotSchema,
	createBudgetAdmissionAuthority,
	HostingQuoteSchema,
	ProviderAccountExposureSchema,
} from "../src/budget-authority.js";
import {
	type BudgetFenceGuardRequest,
	type BudgetFenceTrust,
	canonicalBudgetFenceSettlement,
} from "../src/budget-fence-settlement.js";
import { createPostgresBudgetAdmissionAuthority } from "../src/budget-postgres.js";
import { createSqliteBudgetAdmissionAuthority } from "../src/budget-sqlite.js";

const now = "2026-10-29T12:00:00Z";
const REQUEST = `sha256:${"c".repeat(64)}`;
const PLAN = `sha256:${"d".repeat(64)}`;
const EXECUTION = `sha256:${"e".repeat(64)}`;
const initial = () =>
	create(BudgetLedgerSnapshotSchema, {
		identity: {
			tenantId: "tenant",
			budgetId: "hosting",
			periodId: "2026-10",
			policyRevision: "r1",
		},
		seq: 0,
		limitMicros: 200,
		spentMicros: 0,
		reservedMicros: 0,
		observedAt: "2026-10-29T00:00:00Z",
		validUntil: "2026-11-01T00:00:00Z",
		providerAccounts: [
			{ providerAccountId: "source-account", limitMicros: 200 },
			{ providerAccountId: "dest-account", limitMicros: 200 },
		],
	});
const source = {
	yardId: "old-yard",
	campId: "old-placement",
	providerId: "supabase",
	providerAccountId: "source-account",
	resourceId: "old-db",
	deploymentId: "old-deployment",
	incarnationId: "old-incarnation",
	manifestHash: `sha256:${"6".repeat(64)}`,
	planHash: `sha256:${"7".repeat(64)}`,
};
const destination = {
	yardId: "new-yard",
	campId: "new-placement",
	providerId: "postgres",
	providerAccountId: "dest-account",
	resourceId: "new-db",
	deploymentId: "new-deployment",
	incarnationId: "new-incarnation",
	manifestHash: `sha256:${"8".repeat(64)}`,
	planHash: PLAN,
};
const fenceRequest: BudgetFenceGuardRequest = {
	dataset: "orders",
	operationId: "move-1",
	fenceTokenDigest: `sha256:${"a".repeat(64)}`,
	receiverKeyId: "receiver-key",
	financeKeyId: "finance-key",
	logicalCampId: "orders-camp",
	source,
	destination,
	decision: "to-target",
	executionDigest: EXECUTION,
	expectedRouteGeneration: "42",
	currentSetId: "set:old",
	desiredSetId: "set:new",
	migrationId: "migration-1",
	decisionHead: "5",
};
function fixture() {
	const receiver = generateKeyPairSync("ed25519");
	const finance = generateKeyPairSync("ed25519");
	const trust: BudgetFenceTrust = {
		receivers: [
			{
				keyId: "receiver-key",
				publicKey: receiver.publicKey,
				tenantId: "tenant",
				sourceScopeTenant: "",
				dataset: "orders",
				source,
				destination,
			},
		],
		finance: [
			{
				keyId: "finance-key",
				publicKey: finance.publicKey,
				tenantId: "tenant",
				budgetId: "hosting",
				providerAccounts: [
					{ providerId: "supabase", providerAccountId: "source-account" },
					{ providerId: "postgres", providerAccountId: "dest-account" },
				],
			},
		],
	};
	const quote = create(HostingQuoteSchema, {
		quoteId: "q1",
		yardId: "new-yard",
		providerId: "postgres",
		ownerTenantId: "tenant",
		currency: "USD",
		totalMicros: 40,
		liabilityBoundMicros: 60,
		components: [{ name: "move", costMicros: 40 }],
		requestDigest: REQUEST,
		financialPlanHash: PLAN,
		observedAt: "2026-10-29T00:00:00Z",
		validUntil: "2026-11-01T00:00:00Z",
		providerAccounts: [
			{ providerAccountId: "source-account", liabilityMicros: 20 },
			{ providerAccountId: "dest-account", liabilityMicros: 40 },
		],
	});
	const base = initial();
	if (!base.identity) throw new Error("test identity missing");
	const input = {
		reservationId: "reservation-1",
		requestDigest: REQUEST,
		identity: base.identity,
		quote,
		expectedSeq: 0,
		now,
		fenceSettlementGuard: fenceRequest,
	};
	function evidence(
		reservation: ReturnType<
			ReturnType<typeof createBudgetAdmissionAuthority>["lookup"]
		>,
		actualMicros = 30,
	) {
		const guard = reservation?.fenceSettlementGuard;
		if (!guard || !reservation) throw new Error("guard missing");
		const body = {
			contract: "hobo.fence-operation-receipt/v1" as const,
			scope: { dataset: guard.dataset, tenant: guard.scopeTenant },
			operationId: guard.operationId,
			routeDigest: guard.routeDigest,
			receiverKeyId: guard.receiverKeyId,
			fenceTokenDigest: guard.fenceTokenDigest,
			outcome: "committed" as const,
		};
		const receipt = {
			...body,
			signature: sign(
				null,
				Buffer.from(canonicalFenceOperationReceipt(body)),
				receiver.privateKey,
			).toString("base64url"),
		};
		const result = {
			usageEvidenceRef: "provider-usage:final",
			sourceStoppedEvidenceRef: "source:retired",
			fenceOperationReceiptJson: JSON.stringify(receipt),
			providerAccounts: [
				create(ProviderAccountExposureSchema, {
					providerAccountId: "source-account",
					liabilityMicros: Math.floor(actualMicros / 3),
				}),
				create(ProviderAccountExposureSchema, {
					providerAccountId: "dest-account",
					liabilityMicros: actualMicros - Math.floor(actualMicros / 3),
				}),
			],
			entitlementClaims: reservation.entitlementClaims.map((claim) => ({
				...claim,
			})),
		};
		return {
			...result,
			financeSignature: sign(
				null,
				Buffer.from(
					canonicalBudgetFenceSettlement(reservation, actualMicros, result),
				),
				finance.privateKey,
			).toString("base64url"),
		};
	}
	return { receiver, finance, trust, quote, base, input, evidence };
}

function signWithReceiver(
	receiptJson: string,
	privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"],
) {
	const { signature: _ignored, ...body } = JSON.parse(receiptJson);
	return JSON.stringify({
		...body,
		signature: sign(
			null,
			Buffer.from(canonicalFenceOperationReceipt(body)),
			privateKey,
		).toString("base64url"),
	});
}

function signFinance(
	reservation: Parameters<typeof canonicalBudgetFenceSettlement>[0],
	actualMicros: number,
	evidence: Parameters<typeof canonicalBudgetFenceSettlement>[2],
	privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"],
) {
	return sign(
		null,
		Buffer.from(
			canonicalBudgetFenceSettlement(reservation, actualMicros, evidence),
		),
		privateKey,
	).toString("base64url");
}

describe("receiver-bound budget settlement", () => {
	it("accepts an authenticated fence guard as the priced IaC settlement authority", () => {
		const f = fixture();
		const fields = {
			planDigest: `sha256:${"1".repeat(64)}`,
			inventoryHash: `sha256:${"2".repeat(64)}`,
			modelHash: `sha256:${"3".repeat(64)}`,
			quoteHash: `sha256:${"4".repeat(64)}`,
			evidenceHash: `sha256:${"5".repeat(64)}`,
		};
		const financialPlanHash = stableHash(fields);
		const destinationWithPlan = { ...destination, planHash: financialPlanHash };
		f.quote.financialPlanHash = financialPlanHash;
		const trust = {
			...f.trust,
			receivers: f.trust.receivers.map((r) => ({
				...r,
				destination: destinationWithPlan,
			})),
		};
		const authority = createBudgetAdmissionAuthority({
			snapshot: f.base,
			fenceTrust: trust,
		});
		const iacPricingPin = create(IacPricingPinSchema, {
			...fields,
			validUntil: f.quote.validUntil,
		});
		expect(() =>
			authority.reserve({
				...f.input,
				fenceSettlementGuard: {
					...fenceRequest,
					destination: destinationWithPlan,
					financeKeyId: "unknown",
				},
				iacPricingPin,
			}),
		).toThrow("independently enrolled");
		expect(authority.read(now).reservedMicros).toBe(0);
		const held = authority.reserve({
			...f.input,
			fenceSettlementGuard: {
				...fenceRequest,
				destination: destinationWithPlan,
			},
			iacPricingPin,
		});
		expect(held.fenceSettlementGuard).toBeDefined();
		expect(
			authority.claimExecution({
				reservationId: held.reservationId,
				requestDigest: REQUEST,
				executionDigest: EXECUTION,
			}),
		).toMatchObject({ status: "held", executionDigest: EXECUTION });
	});

	it("retains claimed funds until both the exact receiver and finance authorities sign", () => {
		const f = fixture();
		const authority = createBudgetAdmissionAuthority({
			snapshot: f.base,
			fenceTrust: f.trust,
		});
		const held = authority.reserve(f.input);
		expect(held.fenceSettlementGuard?.routeDigest).toMatch(
			/^sha256:[a-f0-9]{64}$/u,
		);
		if (!held.fenceSettlementGuard) throw new Error("guard missing");
		expect(
			Object.hasOwn(
				JSON.parse(
					toJsonString(
						BudgetFenceSettlementGuardSchema,
						held.fenceSettlementGuard,
					),
				),
				"scopeTenant",
			),
		).toBe(false);
		expect(() =>
			authority.claimExecution({
				reservationId: "reservation-1",
				requestDigest: REQUEST,
				executionDigest: "stale",
			}),
		).toThrow("admitted execution");
		authority.claimExecution({
			reservationId: "reservation-1",
			requestDigest: REQUEST,
			executionDigest: EXECUTION,
		});
		expect(() => authority.release("reservation-1", true, "forged")).toThrow(
			"execution-claimed",
		);
		expect(() =>
			authority.settle("reservation-1", 30, {
				usageEvidenceRef: "forged",
				sourceStoppedEvidenceRef: "forged",
			}),
		).toThrow("terminal receipt");
		expect(authority.read(now).reservedMicros).toBe(60);
		const proof = f.evidence(authority.lookup("reservation-1"));
		expect(() =>
			authority.settle("reservation-1", 30, {
				...proof,
				financeSignature: "A".repeat(86),
			}),
		).toThrow();
		expect(() => authority.settle("reservation-1", 31, proof)).toThrow(
			"financial settlement signature invalid",
		);
		expect(() =>
			authority.settle("reservation-1", 30, {
				...proof,
				usageEvidenceRef: "substituted",
			}),
		).toThrow("financial settlement signature invalid");
		expect(authority.read(now).reservedMicros).toBe(60);
		expect(authority.settle("reservation-1", 30, proof).status).toBe("settled");
		expect(authority.read(now)).toMatchObject({
			reservedMicros: 0,
			spentMicros: 30,
		});
		expect(authority.settle("reservation-1", 30, proof).status).toBe("settled");
		expect(() => authority.settle("reservation-1", 31, proof)).toThrow();
	});

	it("requires matching independently enrolled destination and both funded accounts before reservation", () => {
		const f = fixture();
		const authority = createBudgetAdmissionAuthority({
			snapshot: f.base,
			fenceTrust: f.trust,
		});
		const r0 = f.trust.receivers[0];
		const fin0 = f.trust.finance[0];
		if (!r0 || !fin0) throw new Error("enrollment missing");
		expect(() =>
			authority.reserve({
				...f.input,
				fenceSettlementGuard: {
					...fenceRequest,
					destination: { ...destination, providerAccountId: "foreign" },
				},
			}),
		).toThrow("enrolled receiver");
		expect(() =>
			authority.reserve({
				...f.input,
				fenceSettlementGuard: {
					...fenceRequest,
					source: { ...source, incarnationId: "replacement-incarnation" },
				},
			}),
		).toThrow("enrolled receiver");
		expect(() =>
			authority.reserve({
				...f.input,
				fenceSettlementGuard: { ...fenceRequest, financeKeyId: "unknown" },
			}),
		).toThrow("enrolled fence authorities");
		expect(() =>
			authority.reserve({
				...f.input,
				fenceSettlementGuard: {
					...fenceRequest,
					source: { ...source, resourceId: "foreign-db" },
				},
			}),
		).toThrow("enrolled receiver");
		expect(() =>
			authority.reserve({
				...f.input,
				fenceSettlementGuard: {
					...fenceRequest,
					expectedRouteGeneration: "18446744073709551616",
				},
			}),
		).toThrow("invalid fenced route guard");
		expect(() =>
			createBudgetAdmissionAuthority({
				snapshot: f.base,
				fenceTrust: {
					...f.trust,
					finance: [{ ...fin0, publicKey: r0.publicKey }],
				},
			}).reserve(f.input),
		).toThrow("enrolled receiver");
		const foreignPlanDest = {
			...destination,
			planHash: `sha256:${"9".repeat(64)}`,
		};
		expect(() =>
			createBudgetAdmissionAuthority({
				snapshot: f.base,
				fenceTrust: {
					...f.trust,
					receivers: [{ ...r0, destination: foreignPlanDest }],
				},
			}).reserve({
				...f.input,
				fenceSettlementGuard: { ...fenceRequest, destination: foreignPlanDest },
			}),
		).toThrow("financial plan");
		expect(authority.read(now).reservedMicros).toBe(0);
		authority.reserve(f.input);
		const { fenceSettlementGuard, ...withoutGuard } = f.input;
		expect(fenceSettlementGuard).toBe(fenceRequest);
		expect(() => authority.reserve(withoutGuard)).toThrow("replay differs");
		for (const changed of [
			{ expectedRouteGeneration: "43" },
			{ currentSetId: "newer-current" },
			{ desiredSetId: "newer-desired" },
			{ migrationId: "other-migration" },
			{ decisionHead: "6" },
			{ logicalCampId: "other-camp" },
		]) {
			expect(() =>
				authority.reserve({
					...f.input,
					fenceSettlementGuard: { ...fenceRequest, ...changed },
				}),
			).toThrow("replay differs");
		}
	});

	it("rejects foreign receiver signatures and cross-reservation receipt reuse", () => {
		const f = fixture();
		const authority = createBudgetAdmissionAuthority({
			snapshot: f.base,
			fenceTrust: f.trust,
		});
		authority.reserve(f.input);
		authority.claimExecution({
			reservationId: "reservation-1",
			requestDigest: REQUEST,
			executionDigest: EXECUTION,
		});
		const reservation = authority.lookup("reservation-1");
		if (!reservation) throw new Error("reservation missing");
		const valid = f.evidence(reservation);
		const unsigned = {
			...valid,
			fenceOperationReceiptJson: signWithReceiver(
				valid.fenceOperationReceiptJson,
				generateKeyPairSync("ed25519").privateKey,
			),
		};
		expect(() =>
			authority.settle("reservation-1", 30, {
				...unsigned,
				financeSignature: signFinance(
					reservation,
					30,
					unsigned,
					f.finance.privateKey,
				),
			}),
		).toThrow("receiver signature invalid");
		expect(authority.read(now).reservedMicros).toBe(60);

		authority.reserve({
			...f.input,
			reservationId: "reservation-2",
			expectedSeq: authority.read(now).seq,
		});
		authority.claimExecution({
			reservationId: "reservation-2",
			requestDigest: REQUEST,
			executionDigest: EXECUTION,
		});
		expect(() => authority.settle("reservation-2", 30, valid)).toThrow(
			"receipt scope mismatch",
		);
		expect(authority.read(now).reservedMicros).toBe(120);
	});

	it("replays signed history and rejects a stripped guard, modified receipt or missing enrollment", () => {
		const f = fixture();
		const events: NonNullable<
			Parameters<typeof createBudgetAdmissionAuthority>[0]["priorEvents"]
		>[number][] = [];
		const authority = createBudgetAdmissionAuthority({
			snapshot: f.base,
			fenceTrust: f.trust,
			commit: (e) => events.push(e),
		});
		authority.reserve(f.input);
		authority.claimExecution({
			reservationId: "reservation-1",
			requestDigest: REQUEST,
			executionDigest: EXECUTION,
		});
		authority.settle(
			"reservation-1",
			30,
			f.evidence(authority.lookup("reservation-1")),
		);
		const reopen = (
			priorEvents = events,
			fenceTrust: BudgetFenceTrust | null = f.trust,
		) =>
			createBudgetAdmissionAuthority({
				snapshot: f.base,
				priorEvents,
				...(fenceTrust ? { fenceTrust } : undefined),
			});
		expect(reopen().lookup("reservation-1")?.status).toBe("settled");
		expect(() => reopen(events, null)).toThrow("independently enrolled");
		const enrolledReceiver = f.trust.receivers[0];
		if (!enrolledReceiver) throw new Error("receiver enrollment missing");
		expect(() =>
			reopen(events, {
				...f.trust,
				receivers: [{ ...enrolledReceiver, sourceScopeTenant: "other-scope" }],
			}),
		).toThrow("independently enrolled");
		const mutate = (fn: (copy: typeof events) => void) => {
			const copy = events.map((e) => clone(BudgetAuthorityEventSchema, e));
			fn(copy);
			return copy;
		};
		expect(() =>
			reopen(
				mutate((c) => {
					if (!c[1]?.reservations[0]) throw new Error("fixture missing");
					c[1].reservations[0].fenceSettlementGuard = undefined;
				}),
			),
		).toThrow("immutable fenced reservation");
		expect(() =>
			reopen(
				mutate((c) => {
					const ex = c[1]?.reservations[0]?.providerAccounts[0];
					if (!ex) throw new Error("fixture missing");
					ex.liabilityMicros = 0;
				}),
			),
		).toThrow("immutable fenced reservation");
		expect(() =>
			reopen(
				mutate((c) => {
					const se = c[2]?.reservations[0]?.settlementEvidence;
					if (!se) throw new Error("fixture missing");
					se.financeSignature = "A".repeat(86);
				}),
			),
		).toThrow();
	});

	it("persists the guard across independent SQLite connections and restart", () => {
		const f = fixture();
		const dir = mkdtempSync(join(tmpdir(), "hobo-budget-fence-"));
		const path = join(dir, "authority.sqlite");
		const open = () =>
			createSqliteBudgetAdmissionAuthority({
				path,
				snapshot: f.base,
				fenceTrust: f.trust,
				now: () => now,
			});
		let first: ReturnType<typeof open> | undefined;
		let second: ReturnType<typeof open> | undefined;
		try {
			first = open();
			second = open();
			first.reserve(f.input);
			second.claimExecution({
				reservationId: "reservation-1",
				requestDigest: REQUEST,
				executionDigest: EXECUTION,
			});
			const proof = f.evidence(first.lookup("reservation-1"));
			expect(() =>
				first?.settle("reservation-1", 30, {
					...proof,
					financeSignature: "bad",
				}),
			).toThrow();
			first.close();
			second.close();
			first = second = undefined;
			first = open();
			expect(first.read(now).reservedMicros).toBe(60);
			expect(first.settle("reservation-1", 30, proof).status).toBe("settled");
			first.close();
			first = undefined;
			second = open();
			expect(second.settle("reservation-1", 30, proof).status).toBe("settled");
			expect(second.read(now).spentMicros).toBe(30);
		} finally {
			first?.close();
			second?.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

it.runIf(!!process.env.HOBO_TEST_POSTGRES_URL)(
	"serializes simultaneous receipt settlement and preserves it across PostgreSQL connections",
	async () => {
		const connectionString = process.env.HOBO_TEST_POSTGRES_URL;
		if (!connectionString) throw new Error("test PostgreSQL URL missing");
		const schema = `hobo_fenced_budget_${randomBytes(8).toString("hex")}`;
		const admin = new Pool({ connectionString });
		let pool: Pool | undefined;
		try {
			await admin.query(`CREATE SCHEMA "${schema}"`);
			const activePool = new Pool({
				connectionString,
				options: `-c search_path=${schema}`,
				max: 4,
			});
			pool = activePool;
			const f = fixture();
			const mk = () =>
				createPostgresBudgetAdmissionAuthority({
					pool: activePool,
					snapshot: f.base,
					fenceTrust: f.trust,
					now: () => now,
				});
			const first = mk();
			const second = mk();
			await first.initialize();
			await first.reserve(f.input);
			await second.claimExecution({
				reservationId: "reservation-1",
				requestDigest: REQUEST,
				executionDigest: EXECUTION,
			});
			const proof = f.evidence(await first.lookup("reservation-1"));
			const results = await Promise.allSettled([
				first.settle("reservation-1", 30, proof),
				second.settle("reservation-1", 30, proof),
				second.release("reservation-1", true, "stale-unused"),
			]);
			expect(results.map((r) => r.status)).toEqual([
				"fulfilled",
				"fulfilled",
				"rejected",
			]);
			expect(await second.read(now)).toMatchObject({
				spentMicros: 30,
				reservedMicros: 0,
			});
			const reopened = mk();
			expect((await reopened.lookup("reservation-1"))?.status).toBe("settled");
			expect((await reopened.settle("reservation-1", 30, proof)).status).toBe(
				"settled",
			);
		} finally {
			if (pool) await pool.end();
			await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
			await admin.end();
		}
	},
);

describe("receiver-bound budget settlement generated histories", () => {
	it("retains the hold across forged or mismatched proofs and replay", () => {
		const attacks = fc.constantFrom(
			"receiver",
			"finance",
			"amount",
			"usage-reference",
			"account-usage",
			"receipt-scope",
		);
		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 60 }),
				fc.boolean(),
				fc.array(attacks, { minLength: 1, maxLength: 8 }),
				(actual, markUncertain, attempts) => {
					const f = fixture();
					const attacker = generateKeyPairSync("ed25519");
					const events: NonNullable<
						Parameters<typeof createBudgetAdmissionAuthority>[0]["priorEvents"]
					>[number][] = [];
					const authority = createBudgetAdmissionAuthority({
						snapshot: f.base,
						fenceTrust: f.trust,
						commit(e) {
							events.push(e);
						},
					});
					authority.reserve(f.input);
					if (markUncertain) authority.uncertain("reservation-1");
					const claim = {
						reservationId: "reservation-1",
						requestDigest: REQUEST,
						executionDigest: EXECUTION,
					};
					const proof = f.evidence(authority.lookup("reservation-1"), actual);
					expect(() =>
						authority.settle("reservation-1", actual, proof),
					).toThrow();
					expect(() =>
						authority.claimExecution({ ...claim, executionDigest: PLAN }),
					).toThrow("admitted execution");
					authority.claimExecution(claim);
					const reservation = authority.lookup("reservation-1");
					if (!reservation) throw new Error("reservation missing");
					for (const attack of attempts) {
						const before = authority.read(now);
						const eventCount = events.length;
						let altered = proof;
						let charged = actual;
						if (attack === "receiver") {
							const unsigned = {
								...proof,
								fenceOperationReceiptJson: signWithReceiver(
									proof.fenceOperationReceiptJson,
									attacker.privateKey,
								),
							};
							altered = {
								...unsigned,
								financeSignature: signFinance(
									reservation,
									actual,
									unsigned,
									f.finance.privateKey,
								),
							};
						} else if (attack === "finance") {
							altered = {
								...proof,
								financeSignature: signFinance(
									reservation,
									actual,
									proof,
									attacker.privateKey,
								),
							};
						} else if (attack === "amount") charged++;
						else if (attack === "usage-reference")
							altered = { ...proof, usageEvidenceRef: "substituted" };
						else if (attack === "account-usage")
							altered = {
								...proof,
								providerAccounts: proof.providerAccounts.map((r, i) =>
									i === 0
										? { ...r, liabilityMicros: r.liabilityMicros + 1 }
										: r,
								),
							};
						else if (attack === "receipt-scope")
							altered = {
								...proof,
								fenceOperationReceiptJson: JSON.stringify({
									...JSON.parse(proof.fenceOperationReceiptJson),
									operationId: "other-operation",
								}),
							};
						expect(() =>
							authority.settle("reservation-1", charged, altered),
						).toThrow();
						expect(authority.read(now)).toEqual(before);
						expect(events).toHaveLength(eventCount);
						expect(before.reservedMicros).toBe(60);
						expect(() =>
							authority.release("reservation-1", true, "unused"),
						).toThrow();
						expect(
							createBudgetAdmissionAuthority({
								snapshot: f.base,
								fenceTrust: f.trust,
								priorEvents: events,
							}).read(now),
						).toEqual(before);
					}
					authority.settle("reservation-1", actual, proof);
					const after = authority.read(now);
					expect(after).toMatchObject({
						reservedMicros: 0,
						spentMicros: actual,
					});
					const eventCount = events.length;
					authority.settle("reservation-1", actual, proof);
					expect(events).toHaveLength(eventCount);
					expect(
						createBudgetAdmissionAuthority({
							snapshot: f.base,
							fenceTrust: f.trust,
							priorEvents: events,
						}).read(now),
					).toEqual(after);
				},
			),
			{ seed: 614450, numRuns: 120 },
		);
	}, 30_000);
});
