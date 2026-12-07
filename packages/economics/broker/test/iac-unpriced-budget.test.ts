import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	clone,
	create,
	fromJsonString,
	toJson,
	toJsonString,
} from "@bufbuild/protobuf";
import { isJsonString } from "@hobo/core/json";
import { stableHash } from "@hobo/economics-pricing";
import { afterEach, describe, expect, it } from "vitest";
import {
	IacPricingPinSchema,
	IacUnpricedPolicyProofSchema,
	IacUnpricedScopeProofSchema,
} from "../src/_generated/yard_placement_pb.js";
import {
	BudgetAuthorityEventSchema,
	BudgetIdentitySchema,
	BudgetLedgerSnapshotSchema,
	BudgetProviderAccountSchema,
	createBudgetAdmissionAuthority,
	createSqliteBudgetAdmissionAuthority,
	HostingQuoteSchema,
	type IacPricedSettlementTrust,
	ProviderAccountExposureSchema,
} from "../src/index.js";

const now = "2026-01-02T00:00:00Z";
const end = "2026-01-31T00:00:00Z";
const identity = create(BudgetIdentitySchema, {
	tenantId: "tenant-a",
	budgetId: "hosting",
	periodId: "2026-01",
	policyRevision: "r1",
});
const directories: string[] = [];
afterEach(() => {
	for (const dir of directories.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "hobo-unpriced-budget-"));
	directories.push(dir);
	const options = {
		path: join(dir, "budget.sqlite"),
		now: () => now,
		unpricedScopeTrust: {
			verify: (proof: { signature: string }) =>
				proof.signature === "scope-signature",
			isCurrent: (proof: { signature: string }) =>
				proof.signature === "scope-signature",
			settlement: ({
				reservation,
				actualMicros,
				evidence,
			}: {
				reservation: {
					reservationId: string;
					executionDigest: string;
					financialPlanHash: string;
				};
				actualMicros: number;
				evidence: {
					financeSignature: string;
					usageEvidenceRef: string;
					sourceStoppedEvidenceRef: string;
					providerAccounts: {
						providerAccountId: string;
						liabilityMicros: number;
					}[];
				};
			}) =>
				evidence.sourceStoppedEvidenceRef === "stop:1" &&
				evidence.financeSignature ===
					`${reservation.reservationId}:${reservation.executionDigest}:${reservation.financialPlanHash}:${actualMicros}:${evidence.usageEvidenceRef}:${evidence.sourceStoppedEvidenceRef}:${JSON.stringify(evidence.providerAccounts.map(({ providerAccountId, liabilityMicros }) => ({ providerAccountId, liabilityMicros })))}`,
		},
		snapshot: create(BudgetLedgerSnapshotSchema, {
			identity,
			limitMicros: 3_000_000,
			observedAt: "2026-01-01T00:00:00Z",
			validUntil: end,
			providerAccounts: [
				{ providerAccountId: "account-a", limitMicros: 3_000_000 },
			],
		}),
	};
	const budgetIdentity = options.snapshot.identity;
	if (!budgetIdentity) throw new Error("missing budget identity");
	const unpriced = {
		reservationId: "iac:unpriced",
		requestDigest: `sha256:${"a".repeat(64)}`,
		inventoryHash: `sha256:${"b".repeat(64)}`,
		policyProof: create(IacUnpricedPolicyProofSchema, {
			requestDigest: `sha256:${"a".repeat(64)}`,
			inventoryHash: `sha256:${"b".repeat(64)}`,
			identity,
			policyHash: "policy:1",
			effect: "allow",
			evidenceRef: "approval:1",
			obligationsSatisfied: true,
			observedAt: "2026-01-01T00:00:00Z",
			validUntil: end,
		}),
		scopeProof: create(IacUnpricedScopeProofSchema, {
			identity,
			providerAccountIds: ["account-a"],
			authorityRef: "scope-authority",
			evidenceRef: "exclusive:1",
			ownershipEpoch: "epoch:1",
			observedAt: "2026-01-01T00:00:00Z",
			exclusiveUntilSettled: true,
			noSharedEntitlements: true,
			signature: "scope-signature",
		}),
		identity: budgetIdentity,
		providerAccountIds: ["account-a"],
		expectedSeq: 0,
		now,
	};
	const quote = create(HostingQuoteSchema, {
		quoteId: "priced",
		yardId: "yard-a",
		providerId: "provider-a",
		ownerTenantId: "tenant-a",
		currency: "USD",
		totalMicros: 1_000_000,
		liabilityBoundMicros: 1_000_000,
		observedAt: "2026-01-01T00:00:00Z",
		validUntil: end,
		requestDigest: "priced-request",
		components: [{ name: "compute", costMicros: 1_000_000 }],
		providerAccounts: [
			create(ProviderAccountExposureSchema, {
				providerAccountId: "account-a",
				liabilityMicros: 1_000_000,
			}),
		],
	});
	return { options, unpriced, quote };
}

function pinFields() {
	return {
		planDigest: `sha256:${"a".repeat(64)}`,
		inventoryHash: `sha256:${"b".repeat(64)}`,
		modelHash: `sha256:${"c".repeat(64)}`,
		quoteHash: `sha256:${"d".repeat(64)}`,
		evidenceHash: `sha256:${"e".repeat(64)}`,
	};
}
function makePin(quote: ReturnType<typeof fixture>["quote"]) {
	const fields = pinFields();
	quote.financialPlanHash = stableHash(fields);
	return {
		fields,
		pin: create(IacPricingPinSchema, {
			...fields,
			validUntil: quote.validUntil,
		}),
	};
}
function makeExp(providerAccountId: string, liabilityMicros: number) {
	return create(ProviderAccountExposureSchema, {
		providerAccountId,
		liabilityMicros,
	});
}
function makeUnpricedEv(
	unpriced: ReturnType<typeof fixture>["unpriced"],
	amount: number,
) {
	return {
		usageEvidenceRef: "usage:1",
		sourceStoppedEvidenceRef: "stop:1",
		financeSignature: `${unpriced.reservationId}:exec:1:${unpriced.inventoryHash}:${amount}:usage:1:stop:1:[{"providerAccountId":"account-a","liabilityMicros":${amount}}]`,
		providerAccounts: [makeExp("account-a", amount)],
	};
}
async function withSqliteAsync<T>(
	opts: Parameters<typeof createSqliteBudgetAdmissionAuthority>[0],
	fn: (
		l: ReturnType<typeof createSqliteBudgetAdmissionAuthority>,
	) => Promise<T>,
): Promise<T> {
	const ledger = createSqliteBudgetAdmissionAuthority(opts);
	try {
		return await fn(ledger);
	} finally {
		ledger.close();
	}
}
function withSqlite<T>(
	opts: Parameters<typeof createSqliteBudgetAdmissionAuthority>[0],
	fn: (l: ReturnType<typeof createSqliteBudgetAdmissionAuthority>) => T,
): T {
	const ledger = createSqliteBudgetAdmissionAuthority(opts);
	try {
		return fn(ledger);
	} finally {
		ledger.close();
	}
}
function pricedInput(
	quote: ReturnType<typeof fixture>["quote"],
	expectedSeq = 0,
	iacPricingPin?: ReturnType<typeof makePin>["pin"],
) {
	return {
		reservationId: "priced",
		requestDigest: quote.requestDigest,
		quote,
		...(iacPricingPin ? { iacPricingPin } : undefined),
		identity,
		expectedSeq,
		now,
	};
}
function claimPriced(
	ledger: Pick<
		ReturnType<typeof createBudgetAdmissionAuthority>,
		"reserve" | "claimExecution"
	>,
	quote: ReturnType<typeof fixture>["quote"],
	pin: ReturnType<typeof makePin>["pin"],
) {
	ledger.reserve(pricedInput(quote, 0, pin));
	ledger.claimExecution({
		reservationId: "priced",
		requestDigest: quote.requestDigest,
		executionDigest: "exec:1",
		expectedSeq: 1,
	});
}

describe("durable unbounded liability admission", () => {
	it.each([
		"verify",
		"isCurrent",
	] as const)("refuses a rejected asynchronous %s check without a hold or unhandled rejection", async (field) => {
		const { options, unpriced } = fixture();
		await withSqliteAsync(
			{
				...options,
				unpricedScopeTrust: {
					...options.unpricedScopeTrust,
					[field]: (() =>
						Promise.reject(new Error("authority unavailable"))) as never,
				},
			},
			async (ledger) => {
				expect(() => ledger.reserveUnbounded(unpriced)).toThrow();
				await new Promise<void>((resolve) => setImmediate(resolve));
				expect(ledger.read(now).unboundedExposureCount).toBe(0);
			},
		);
	});

	it("retains claimed unpriced and priced holds when asynchronous settlement verification rejects", async () => {
		const f1 = fixture();
		await withSqliteAsync(
			{
				...f1.options,
				unpricedScopeTrust: {
					...f1.options.unpricedScopeTrust,
					settlement: (() =>
						Promise.reject(new Error("authority unavailable"))) as never,
				},
			},
			async (ledger) => {
				ledger.reserveUnbounded(f1.unpriced);
				ledger.claimExecution({
					reservationId: f1.unpriced.reservationId,
					requestDigest: f1.unpriced.requestDigest,
					executionDigest: "exec:1",
					expectedSeq: 1,
				});
				expect(() =>
					ledger.settle(f1.unpriced.reservationId, 0, {
						...makeUnpricedEv(f1.unpriced, 0),
						financeSignature: "verified-evidence",
					}),
				).toThrow();
				await new Promise<void>((resolve) => setImmediate(resolve));
				expect(ledger.lookup(f1.unpriced.reservationId)).toMatchObject({
					status: "held",
					unboundedExposure: true,
					executionDigest: "exec:1",
				});
				expect(ledger.read(now).unboundedExposureCount).toBe(1);
			},
		);

		const f2 = fixture();
		const { pin } = makePin(f2.quote);
		await withSqliteAsync(
			{
				...f2.options,
				iacPricedSettlementTrust: {
					verify: (() =>
						Promise.reject(new Error("authority unavailable"))) as never,
				},
			},
			async (ledger) => {
				claimPriced(ledger, f2.quote, pin);
				expect(() =>
					ledger.settle("priced", 0, {
						...makeUnpricedEv(f2.unpriced, 0),
						financeSignature: "verified-evidence",
					}),
				).toThrow();
				await new Promise<void>((resolve) => setImmediate(resolve));
				expect(ledger.lookup("priced")).toMatchObject({
					status: "held",
					executionDigest: "exec:1",
				});
				expect(ledger.read(now).reservedMicros).toBe(1_000_000);
			},
		);
	});

	it("exhausts bounded admission, claim, revocation, settlement and replay sequences", () => {
		const { options, unpriced, quote } = fixture();
		const actions = [
			"priced",
			"unpriced",
			"claim",
			"forge",
			"settle",
			"release",
			"revoke",
			"replay",
		] as const;
		const policyProofHash = stableHash(
			toJson(IacUnpricedPolicyProofSchema, unpriced.policyProof, {
				alwaysEmitImplicit: true,
			}),
		);
		const scopeProofHash = stableHash(
			toJson(IacUnpricedScopeProofSchema, unpriced.scopeProof, {
				alwaysEmitImplicit: true,
			}),
		);
		const evidence = {
			usageEvidenceRef: "usage:1",
			sourceStoppedEvidenceRef: "stop:1",
			providerAccounts: [
				create(ProviderAccountExposureSchema, {
					providerAccountId: "account-a",
					liabilityMicros: 0,
				}),
			],
			financeSignature: `${unpriced.reservationId}:exec:1:${unpriced.inventoryHash}:0:usage:1:stop:1:[{"providerAccountId":"account-a","liabilityMicros":0}]`,
		};

		for (let sequence = 0; sequence < actions.length ** 4; sequence++) {
			let active = true;
			const trust = { ...options.unpricedScopeTrust, isCurrent: () => active };
			const events: ReturnType<
				typeof create<typeof BudgetAuthorityEventSchema>
			>[] = [];
			const open = () =>
				createBudgetAdmissionAuthority({
					snapshot: options.snapshot,
					priorEvents: events,
					unpricedScopeTrust: trust,
					commit: (event) => {
						events.push(clone(BudgetAuthorityEventSchema, event));
					},
				});
			let ledger = open();
			let priced = false;
			let state: "missing" | "held" | "claimed" | "released" | "settled" =
				"missing";
			let n = sequence;
			for (let step = 0; step < 4; step++) {
				const action = actions[n % actions.length];
				n = Math.floor(n / actions.length);
				const seq = ledger.read(now).seq;
				if (action === "priced") {
					const run = () =>
						ledger.reserve({
							reservationId: "priced",
							requestDigest: quote.requestDigest,
							quote,
							identity,
							expectedSeq: seq,
							now,
						});
					if (!priced && (state === "held" || state === "claimed"))
						expect(run).toThrow();
					else {
						run();
						priced = true;
					}
				} else if (action === "unpriced") {
					const run = () =>
						ledger.reserveUnbounded({ ...unpriced, expectedSeq: seq });
					if (
						!active ||
						state === "released" ||
						(state === "missing" && priced)
					)
						expect(run).toThrow();
					else {
						run();
						if (state === "missing") state = "held";
					}
				} else if (action === "claim") {
					const run = () =>
						ledger.claimExecution({
							reservationId: unpriced.reservationId,
							requestDigest: unpriced.requestDigest,
							executionDigest: "exec:1",
							expectedSeq: seq,
							now,
						});
					if (active && (state === "held" || state === "claimed")) {
						run();
						state = "claimed";
					} else expect(run).toThrow();
				} else if (action === "forge") {
					expect(() =>
						ledger.settle(unpriced.reservationId, 0, {
							...evidence,
							financeSignature: "forged",
						}),
					).toThrow();
				} else if (action === "settle" && state === "claimed") {
					ledger.settle(unpriced.reservationId, 0, evidence);
					state = "settled";
				} else if (action === "release") {
					const run = () =>
						ledger.release(unpriced.reservationId, true, "unused");
					if (state === "held") {
						run();
						state = "released";
					} else if (state !== "released") expect(run).toThrow();
				} else if (action === "revoke") active = false;
				else if (action === "replay") ledger = open();
				const snapshot = ledger.read(now);
				expect(snapshot.unboundedExposureCount).toBe(
					state === "held" || state === "claimed" ? 1 : 0,
				);
				expect(snapshot.reservedMicros).toBe(priced ? 1_000_000 : 0);
				expect(
					!(snapshot.unboundedExposureCount > 0 && snapshot.reservedMicros > 0),
				).toBe(true);
				expect(
					ledger.revalidateUnbounded({
						reservationId: unpriced.reservationId,
						requestDigest: unpriced.requestDigest,
						inventoryHash: unpriced.inventoryHash,
						executionDigest: "exec:1",
						policyProofHash,
						scopeProofHash,
						now,
					}),
				).toBe(state === "claimed" && active);
			}
		}
	}, 30_000);

	it("captures enrolled verifier, blocks bounded overlap, preserves multi-connection/multi-op holds, and checks proofs & expiry", async () => {
		const { options, unpriced } = fixture();
		withSqlite(options, (ledger) => {
			options.unpricedScopeTrust.verify = () => true;
			const forgedScope = clone(
				IacUnpricedScopeProofSchema,
				unpriced.scopeProof,
			);
			forgedScope.signature = "forged";
			expect(() =>
				ledger.reserveUnbounded({ ...unpriced, scopeProof: forgedScope }),
			).toThrow("exclusive financial scope");
		});

		const f1 = fixture();
		withSqlite(f1.options, (ledger) => {
			expect(ledger.reserveUnbounded(f1.unpriced)).toMatchObject({
				status: "held",
				unboundedExposure: true,
			});
			expect(ledger.read(now).unboundedExposureCount).toBe(1);
			expect(() => ledger.reserve(pricedInput(f1.quote, 1))).toThrow(
				"unbounded",
			);
			expect(
				ledger.claimExecution({
					reservationId: f1.unpriced.reservationId,
					requestDigest: f1.unpriced.requestDigest,
					executionDigest: "exec:1",
					expectedSeq: 1,
				}).unboundedExposure,
			).toBe(true);
			expect(() =>
				ledger.release(f1.unpriced.reservationId, true, "not-used"),
			).toThrow();
			ledger.settle(
				f1.unpriced.reservationId,
				1_200_000,
				makeUnpricedEv(f1.unpriced, 1_200_000),
			);
			expect(ledger.read(now)).toMatchObject({
				spentMicros: 1_200_000,
				unboundedExposureCount: 0,
			});
		});
		withSqlite(f1.options, (reopened) => {
			expect(reopened.lookup(f1.unpriced.reservationId)).toMatchObject({
				status: "settled",
				unboundedExposure: true,
				actualMicros: 1_200_000,
			});
			expect(reopened.read(now).unboundedExposureCount).toBe(0);
		});

		for (const liabilityMicros of [0, 1_000_000]) {
			const f2 = fixture();
			f2.quote.totalMicros = f2.quote.liabilityBoundMicros = liabilityMicros;
			for (const c of f2.quote.components) c.costMicros = liabilityMicros;
			for (const a of f2.quote.providerAccounts)
				a.liabilityMicros = liabilityMicros;
			withSqlite(f2.options, (ledger) => {
				ledger.reserve(pricedInput(f2.quote));
				expect(() =>
					ledger.reserveUnbounded({ ...f2.unpriced, expectedSeq: 1 }),
				).toThrow("bounded");
				expect(ledger.read(now)).toMatchObject({
					reservedMicros: liabilityMicros,
					unboundedExposureCount: 0,
				});
				expect(ledger.lookup("priced")).toMatchObject({
					status: "held",
					unboundedExposure: false,
				});
				ledger.release("priced", true, "verified-unused");
				expect(
					ledger.reserveUnbounded({ ...f2.unpriced, expectedSeq: 2 }),
				).toMatchObject({ status: "held", unboundedExposure: true });
			});
		}

		const f3 = fixture();
		const one = createSqliteBudgetAdmissionAuthority(f3.options);
		const two = createSqliteBudgetAdmissionAuthority(f3.options);
		try {
			one.reserveUnbounded(f3.unpriced);
			expect(two.read(now).unboundedExposureCount).toBe(1);
			expect(two.reserveUnbounded(f3.unpriced).unboundedExposure).toBe(true);
			expect(() =>
				two.reserveUnbounded({ ...f3.unpriced, requestDigest: "different" }),
			).toThrow();
			expect(() => two.reserve(pricedInput(f3.quote))).toThrow();
		} finally {
			one.close();
			two.close();
		}
		withSqlite(f3.options, (reopened) => {
			expect(reopened.read(now).unboundedExposureCount).toBe(1);
			reopened.release(f3.unpriced.reservationId, true, "verified-unused");
			expect(reopened.read(now).unboundedExposureCount).toBe(0);
		});

		const f4 = fixture();
		withSqlite(f4.options, (ledger) => {
			ledger.reserveUnbounded(f4.unpriced);
			const d2 = `sha256:${"d".repeat(64)}`;
			const second = {
				...f4.unpriced,
				reservationId: "iac:destroy",
				requestDigest: d2,
				expectedSeq: 1,
				policyProof: create(IacUnpricedPolicyProofSchema, {
					...f4.unpriced.policyProof,
					requestDigest: d2,
				}),
			};
			ledger.reserveUnbounded(second);
			expect(ledger.read(now).unboundedExposureCount).toBe(2);
			ledger.release(f4.unpriced.reservationId, true, "unused:1");
			expect(ledger.read(now).unboundedExposureCount).toBe(1);
			expect(() => ledger.reserve(pricedInput(f4.quote, 3))).toThrow(
				"unbounded",
			);
			ledger.release(second.reservationId, true, "unused:2");
			expect(ledger.read(now).unboundedExposureCount).toBe(0);

			const f5 = fixture();
			withSqlite(f5.options, (scopeLedger) => {
				scopeLedger.reserveUnbounded(f5.unpriced);
				const changed = scopeLedger.read(now);
				changed.providerAccounts.push(
					create(BudgetProviderAccountSchema, {
						providerAccountId: "account-b",
						limitMicros: 1_000_000,
					}),
				);
				expect(() => scopeLedger.configure(changed, 1, now)).toThrow(
					"financial scopes",
				);
			});
		});

		const f6 = fixture();
		withSqlite(f6.options, (ledger) => {
			ledger.reserveUnbounded(f6.unpriced);
			ledger.claimExecution({
				reservationId: f6.unpriced.reservationId,
				requestDigest: f6.unpriced.requestDigest,
				executionDigest: "exec:1",
				expectedSeq: 1,
			});
			const ev = makeUnpricedEv(f6.unpriced, 0);
			for (const bad of [
				{ ...ev, financeSignature: "" },
				{ ...ev, financeSignature: "forged" },
				{ ...ev, sourceStoppedEvidenceRef: "still-running" },
				{ ...ev, providerAccounts: [makeExp("account-b", 0)] },
				{ ...ev, providerAccounts: [makeExp("account-a", 1)] },
			])
				expect(() =>
					ledger.settle(f6.unpriced.reservationId, 0, bad),
				).toThrow();
			expect(() => ledger.settle(f6.unpriced.reservationId, 1, ev)).toThrow();
			expect(ledger.read(now).unboundedExposureCount).toBe(1);
			ledger.settle(f6.unpriced.reservationId, 0, ev);
			expect(ledger.read(now).unboundedExposureCount).toBe(0);
		});

		const f7 = fixture();
		const owners = new Set(["hosting/2026-01", "other-budget/2026-02"]);
		const sharedTrust = {
			...f7.options.unpricedScopeTrust,
			verify: (proof: { signature: string }) =>
				proof.signature === "scope-signature" && owners.size === 1,
			isCurrent: () => owners.size === 1,
		};
		const otherSnapshot = clone(
			BudgetLedgerSnapshotSchema,
			f7.options.snapshot,
		);
		otherSnapshot.identity = create(BudgetIdentitySchema, {
			...identity,
			budgetId: "other-budget",
			periodId: "2026-02",
		});
		const sOne = createSqliteBudgetAdmissionAuthority({
			...f7.options,
			unpricedScopeTrust: sharedTrust,
		});
		const sOther = createSqliteBudgetAdmissionAuthority({
			...f7.options,
			path: `${f7.options.path}.other`,
			unpricedScopeTrust: sharedTrust,
			snapshot: otherSnapshot,
		});
		try {
			const second = {
				...f7.unpriced,
				reservationId: "iac:other",
				identity: otherSnapshot.identity,
				policyProof: create(IacUnpricedPolicyProofSchema, {
					...f7.unpriced.policyProof,
					identity: otherSnapshot.identity,
				}),
				scopeProof: create(IacUnpricedScopeProofSchema, {
					...f7.unpriced.scopeProof,
					identity: otherSnapshot.identity,
				}),
			};
			const attempts = await Promise.allSettled([
				Promise.resolve().then(() => sOne.reserveUnbounded(f7.unpriced)),
				Promise.resolve().then(() => sOther.reserveUnbounded(second)),
			]);
			expect(attempts.map((r) => r.status)).toEqual(["rejected", "rejected"]);
			expect([
				sOne.read(now).unboundedExposureCount,
				sOther.read(now).unboundedExposureCount,
			]).toEqual([0, 0]);
		} finally {
			sOne.close();
			sOther.close();
		}

		const f8 = fixture();
		const acct = f8.options.snapshot.providerAccounts[0];
		if (!acct) throw new Error("missing account");
		acct.providerAccountId = "provider-alias";
		f8.unpriced.providerAccountIds = f8.unpriced.scopeProof.providerAccountIds =
			["provider-alias"];
		withSqlite(
			{
				...f8.options,
				unpricedScopeTrust: {
					...f8.options.unpricedScopeTrust,
					verify: (proof) =>
						proof.providerAccountIds.every((id) => id !== "provider-alias"),
				},
			},
			(ledger) => {
				expect(() => ledger.reserveUnbounded(f8.unpriced)).toThrow(
					"exclusive financial scope",
				);
				expect(ledger.read(now).unboundedExposureCount).toBe(0);
			},
		);

		const { options: baseOpts, unpriced: baseUnpriced } = fixture();
		const { unpricedScopeTrust: _t, ...withoutTrust } = baseOpts;
		for (const opts of [
			withoutTrust,
			{
				...baseOpts,
				unpricedScopeTrust: {
					...baseOpts.unpricedScopeTrust,
					verify: (() => Promise.resolve(true)) as never,
				},
			},
		]) {
			withSqlite(opts, (ledger) => {
				expect(() => ledger.reserveUnbounded(baseUnpriced)).toThrow(
					"exclusive financial scope",
				);
				expect(ledger.read(now).unboundedExposureCount).toBe(0);
			});
		}

		for (const kind of [
			"signature",
			"shared",
			"temporary",
			"account",
		] as const) {
			const f = fixture();
			withSqlite(f.options, (ledger) => {
				const scopeProof = clone(
					IacUnpricedScopeProofSchema,
					f.unpriced.scopeProof,
				);
				if (kind === "signature") scopeProof.signature = "forged";
				if (kind === "shared") scopeProof.noSharedEntitlements = false;
				if (kind === "temporary") scopeProof.exclusiveUntilSettled = false;
				if (kind === "account")
					scopeProof.providerAccountIds = ["other-account"];
				expect(() =>
					ledger.reserveUnbounded({ ...f.unpriced, scopeProof }),
				).toThrow();
				expect(ledger.read(now).unboundedExposureCount).toBe(0);
			});
		}

		for (const kind of [
			"deny",
			"approval",
			"obligations",
			"expired",
			"wrong-scope",
		] as const) {
			const f = fixture();
			withSqlite(f.options, (ledger) => {
				const policyProof = create(
					IacUnpricedPolicyProofSchema,
					f.unpriced.policyProof,
				);
				if (kind === "deny") policyProof.effect = "deny";
				if (kind === "approval") policyProof.effect = "require-approval";
				if (kind === "obligations") policyProof.obligationsSatisfied = false;
				if (kind === "expired") policyProof.validUntil = now;
				if (kind === "wrong-scope")
					policyProof.inventoryHash = `sha256:${"f".repeat(64)}`;
				expect(() =>
					ledger.reserveUnbounded({ ...f.unpriced, policyProof }),
				).toThrow();
				expect(ledger.read(now).unboundedExposureCount).toBe(0);
			});
		}

		let clock = now;
		const f9 = fixture();
		withSqlite({ ...f9.options, now: () => clock }, (ledger) => {
			f9.unpriced.policyProof.validUntil = "2026-01-10T00:00:00Z";
			ledger.reserveUnbounded(f9.unpriced);
			clock = f9.unpriced.policyProof.validUntil;
			expect(() =>
				ledger.claimExecution({
					reservationId: f9.unpriced.reservationId,
					requestDigest: f9.unpriced.requestDigest,
					executionDigest: "exec:late",
					expectedSeq: 1,
				}),
			).toThrow("unpriced policy authorization is stale");
			clock = now;
			expect(ledger.read(now).unboundedExposureCount).toBe(1);
		});
	});
});

it("rejects forged or zeroed settlement replay/persisted SQLite journals and priced hold tampering", () => {
	const f1 = fixture();
	const ev1: ReturnType<typeof create<typeof BudgetAuthorityEventSchema>>[] =
		[];
	const l1 = createBudgetAdmissionAuthority({
		snapshot: f1.options.snapshot,
		unpricedScopeTrust: f1.options.unpricedScopeTrust,
		commit: (e) => ev1.push(clone(BudgetAuthorityEventSchema, e)),
	});
	l1.reserveUnbounded(f1.unpriced);
	l1.claimExecution({
		reservationId: f1.unpriced.reservationId,
		requestDigest: f1.unpriced.requestDigest,
		executionDigest: "exec:1",
		expectedSeq: 1,
		now,
	});
	l1.settle(
		f1.unpriced.reservationId,
		1_200_000,
		makeUnpricedEv(f1.unpriced, 1_200_000),
	);
	const s1 = ev1.at(-1);
	const a1 = s1?.snapshot?.providerAccounts[0];
	if (!s1?.snapshot || !a1) throw new Error("missing settlement");
	s1.snapshot.spentMicros = a1.spentMicros = 0;
	expect(() =>
		createBudgetAdmissionAuthority({
			snapshot: f1.options.snapshot,
			priorEvents: ev1,
			unpricedScopeTrust: f1.options.unpricedScopeTrust,
		}),
	).toThrow();

	const f2 = fixture();
	const { pin: pin2 } = makePin(f2.quote);
	const ev2: ReturnType<typeof create<typeof BudgetAuthorityEventSchema>>[] =
		[];
	createBudgetAdmissionAuthority({
		snapshot: f2.options.snapshot,
		iacPricedSettlementTrust: { verify: () => false },
		commit: (e) => ev2.push(clone(BudgetAuthorityEventSchema, e)),
	}).reserve(pricedInput(f2.quote, 0, pin2));
	const first = ev2[0];
	if (!first) throw new Error("missing event");
	const forged = clone(BudgetAuthorityEventSchema, first);
	const a2 = forged.snapshot?.providerAccounts[0];
	const r2 = forged.reservations[0];
	const ex2 = r2?.providerAccounts[0];
	if (!forged.snapshot || !a2 || !r2 || !ex2) throw new Error("missing data");
	forged.type = "budget.ExecutionClaimed";
	forged.snapshot.seq++;
	forged.snapshot.reservedMicros =
		a2.reservedMicros =
		r2.reservedMicros =
		ex2.liabilityMicros =
			0;
	r2.ledgerSeq++;
	r2.executionDigest = "exec:1";
	ev2.push(forged);
	expect(() =>
		createBudgetAdmissionAuthority({
			snapshot: f2.options.snapshot,
			priorEvents: ev2,
		}),
	).toThrow();

	const f3 = fixture();
	withSqlite(f3.options, (ledger) => {
		ledger.reserveUnbounded(f3.unpriced);
		ledger.claimExecution({
			reservationId: f3.unpriced.reservationId,
			requestDigest: f3.unpriced.requestDigest,
			executionDigest: "exec:1",
			expectedSeq: 1,
		});
		ledger.settle(
			f3.unpriced.reservationId,
			1_200_000,
			makeUnpricedEv(f3.unpriced, 1_200_000),
		);
	});
	const db = new DatabaseSync(f3.options.path);
	const row = db.prepare("SELECT body FROM budget_events WHERE seq=3").get();
	if (!isJsonString(row?.body)) throw new Error("settlement missing");
	const parsed = fromJsonString(BudgetAuthorityEventSchema, row.body);
	if (!parsed.snapshot?.providerAccounts[0])
		throw new Error("settlement snapshot missing");
	parsed.snapshot.spentMicros =
		parsed.snapshot.providerAccounts[0].spentMicros = 0;
	db.prepare("UPDATE budget_events SET body=? WHERE seq=3").run(
		toJsonString(BudgetAuthorityEventSchema, parsed),
	);
	db.close();
	withSqlite(f3.options, (reopened) =>
		expect(() => reopened.read(now)).toThrow(),
	);
});

it("keeps legacy priced holds readable and gates claim/revalidation on settlement trust", () => {
	const { options, quote } = fixture();
	const { fields, pin } = makePin(quote);
	const requestDigest = stableHash({
		requestId: "priced",
		targetId: "yard-a",
		tenantId: "tenant-a",
		financialPlanHash: quote.financialPlanHash,
	});
	quote.requestDigest = requestDigest;
	const executionDigest = stableHash({
		kind: "iac-target-execution",
		requestDigest,
		planDigest: fields.planDigest,
	});
	const events: ReturnType<typeof create<typeof BudgetAuthorityEventSchema>>[] =
		[];
	const writer = createBudgetAdmissionAuthority({
		snapshot: options.snapshot,
		iacPricedSettlementTrust: { verify: () => false },
		commit: (e) => events.push(clone(BudgetAuthorityEventSchema, e)),
	});
	const input = pricedInput(quote, 0, pin);
	writer.reserve(input);
	const untrusted = createBudgetAdmissionAuthority({
		snapshot: options.snapshot,
		priorEvents: events,
	});
	expect(untrusted.lookup("priced")).toMatchObject({
		status: "held",
		reservedMicros: 1_000_000,
	});
	expect(untrusted.reserve(input)).toMatchObject({ status: "held" });
	expect(() =>
		untrusted.claimExecution({
			reservationId: "priced",
			requestDigest,
			executionDigest,
			expectedSeq: 1,
		}),
	).toThrow("settlement authority");
	expect(untrusted.read(now).reservedMicros).toBe(1_000_000);
	writer.claimExecution({
		reservationId: "priced",
		requestDigest,
		executionDigest,
		expectedSeq: 1,
	});
	const claimed = createBudgetAdmissionAuthority({
		snapshot: options.snapshot,
		priorEvents: events,
	});
	expect(
		claimed.claimExecution({
			reservationId: "priced",
			requestDigest,
			executionDigest,
			expectedSeq: 2,
		}),
	).toMatchObject({ status: "held", executionDigest });
	const rev = {
		reservationId: "priced",
		requestId: "priced",
		targetId: "yard-a",
		tenantId: "tenant-a",
		requestDigest,
		planDigest: fields.planDigest,
		inventoryHash: fields.inventoryHash,
		modelHash: fields.modelHash,
		quoteHash: fields.quoteHash,
		now,
	};
	expect([claimed.revalidatePriced(rev), writer.revalidatePriced(rev)]).toEqual(
		[false, true],
	);
});

it("enforces authenticated priced & unpriced settlement replay, trust verification, and evidence immutability", () => {
	const fUnp = fixture();
	const trusted = fUnp.options.unpricedScopeTrust.settlement;
	withSqlite(
		{
			...fUnp.options,
			unpricedScopeTrust: {
				...fUnp.options.unpricedScopeTrust,
				settlement: (input) =>
					input.reservation.status === "held" && trusted(input),
			},
		},
		(ledger) => {
			ledger.reserveUnbounded(fUnp.unpriced);
			ledger.claimExecution({
				reservationId: fUnp.unpriced.reservationId,
				requestDigest: fUnp.unpriced.requestDigest,
				executionDigest: "exec:1",
				expectedSeq: 1,
			});
			const ev = makeUnpricedEv(fUnp.unpriced, 1_200_000);
			ledger.settle(fUnp.unpriced.reservationId, 1_200_000, ev);
			expect(
				ledger.settle(fUnp.unpriced.reservationId, 1_200_000, ev).status,
			).toBe("settled");
			expect(() => ledger.settle(fUnp.unpriced.reservationId, 0, ev)).toThrow();
			const after = ledger.read(now);
			expect(after.spentMicros).toBe(1_200_000);
			if (!after.identity) throw new Error("identity missing");
			after.identity.policyRevision = "r2";
			ledger.configure(after, after.seq, now);
			expect(ledger.read(now).spentMicros).toBe(1_200_000);
		},
	);

	const fFab = fixture();
	const { pin: pinFab } = makePin(fFab.quote);
	withSqlite(
		{ ...fFab.options, iacPricedSettlementTrust: { verify: () => false } },
		(ledger) => {
			claimPriced(ledger, fFab.quote, pinFab);
			expect(() =>
				ledger.settle("priced", 0, {
					usageEvidenceRef: "fabricated",
					sourceStoppedEvidenceRef: "fabricated",
					providerAccounts: [makeExp("account-a", 0)],
				}),
			).toThrow();
			expect([
				ledger.lookup("priced")?.status,
				ledger.read(now).reservedMicros,
			]).toEqual(["held", 1_000_000]);
		},
	);

	const fExact = fixture();
	const { pin: pinExact } = makePin(fExact.quote);
	const evExact: ReturnType<
		typeof create<typeof BudgetAuthorityEventSchema>
	>[] = [];
	const trust: IacPricedSettlementTrust = {
		verify: ({ reservation, actualMicros, evidence }) =>
			reservation.status === "held" &&
			reservation.identity?.tenantId === "tenant-a" &&
			reservation.reservationId === "priced" &&
			reservation.requestDigest === fExact.quote.requestDigest &&
			reservation.executionDigest === "exec:1" &&
			reservation.financialPlanHash === fExact.quote.financialPlanHash &&
			actualMicros === 500_000 &&
			evidence.usageEvidenceRef === "usage:1" &&
			evidence.sourceStoppedEvidenceRef === "stop:1" &&
			evidence.financeSignature === "signed-exact-claim" &&
			evidence.providerAccounts.length === 1 &&
			evidence.providerAccounts[0]?.providerAccountId === "account-a" &&
			evidence.providerAccounts[0]?.liabilityMicros === 500_000,
	};
	const lExact = createBudgetAdmissionAuthority({
		snapshot: fExact.options.snapshot,
		iacPricedSettlementTrust: trust,
		commit: (e) => evExact.push(clone(BudgetAuthorityEventSchema, e)),
	});
	claimPriced(lExact, fExact.quote, pinExact);
	const proofExact = {
		usageEvidenceRef: "usage:1",
		sourceStoppedEvidenceRef: "stop:1",
		financeSignature: "signed-exact-claim",
		providerAccounts: [makeExp("account-a", 500_000)],
	};
	lExact.settle("priced", 500_000, proofExact);
	expect(() =>
		createBudgetAdmissionAuthority({
			snapshot: fExact.options.snapshot,
			priorEvents: evExact,
			iacPricedSettlementTrust: trust,
		}),
	).not.toThrow();
	const sExact = evExact.at(-1);
	const aExact = sExact?.snapshot?.providerAccounts[0];
	if (!sExact?.snapshot || !aExact) throw new Error("missing settlement");
	sExact.snapshot.spentMicros = aExact.spentMicros = 0;
	expect(() =>
		createBudgetAdmissionAuthority({
			snapshot: fExact.options.snapshot,
			priorEvents: evExact,
			iacPricedSettlementTrust: trust,
		}),
	).toThrow();

	withSqlite(
		{ ...fExact.options, iacPricedSettlementTrust: trust },
		(ledger) => {
			claimPriced(ledger, fExact.quote, pinExact);
			expect(() =>
				ledger.settle("priced", 500_000, {
					...proofExact,
					financeSignature: "forged",
				}),
			).toThrow();
			expect(() => ledger.settle("priced", 500_001, proofExact)).toThrow();
			expect(ledger.lookup("priced")?.status).toBe("held");
			ledger.settle("priced", 500_000, proofExact);
			expect([
				ledger.read(now).spentMicros,
				ledger.settle("priced", 500_000, proofExact).status,
			]).toEqual([500_000, "settled"]);
			expect(() => ledger.settle("priced", 0, proofExact)).toThrow();
		},
	);
	withSqlite(
		{ ...fExact.options, iacPricedSettlementTrust: trust },
		(reopened) => expect(reopened.lookup("priced")?.status).toBe("settled"),
	);
	withSqlite(fExact.options, (missingTrust) =>
		expect(() => missingTrust.read(now)).toThrow(),
	);

	const fGet = fixture();
	const { pin: pinGet } = makePin(fGet.quote);
	withSqlite(
		{
			...fGet.options,
			iacPricedSettlementTrust: {
				verify: ({ reservation, actualMicros, evidence }) =>
					reservation.reservationId === "priced" &&
					actualMicros === 100 &&
					evidence.financeSignature === "signed" &&
					evidence.sourceStoppedEvidenceRef === "trusted-stop",
			},
		},
		(ledger) => {
			claimPriced(ledger, fGet.quote, pinGet);
			let reads = 0;
			ledger.settle("priced", 100, {
				usageEvidenceRef: "usage",
				get sourceStoppedEvidenceRef() {
					return ++reads <= 2 ? "trusted-stop" : "forged-stop";
				},
				financeSignature: "signed",
				providerAccounts: [makeExp("account-a", 100)],
			});
			expect(
				ledger.lookup("priced")?.settlementEvidence?.sourceStoppedEvidenceRef,
			).toBe("trusted-stop");
		},
	);
});
