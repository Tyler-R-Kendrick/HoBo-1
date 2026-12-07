import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clone, create } from "@bufbuild/protobuf";
import {
	createTargetPricingInventory,
	ProviderAgreementSchema,
	RateCardSchema,
	targetPricingUnavailable,
} from "@hobo/economics-pricing";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	fixedCharge,
	makeScenario,
	perUnitCharge,
	rehashScenario,
	usage,
	workload,
} from "../../pricing/test/fixtures.js";
import {
	admitUnpricedIacTarget,
	type BudgetIdentity,
	BudgetLedgerSnapshotSchema,
	createIacFinancialServices,
	createSqliteBudgetAdmissionAuthority,
	IacUnpricedPolicyProofSchema,
	IacUnpricedScopeProofSchema,
} from "../src/index.js";

const now = "2026-01-02T00:00:00Z";
const end = "2026-01-31T00:00:00Z";
const directories: string[] = [];
afterEach(() => {
	for (const path of directories.splice(0))
		rmSync(path, { recursive: true, force: true });
});

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "hobo-unpriced-service-"));
	directories.push(dir);
	const authority = createSqliteBudgetAdmissionAuthority({
		path: join(dir, "budget.sqlite"),
		now: () => now,
		unpricedScopeTrust: {
			verify: (proof) => proof.signature === "scope-signature",
			isCurrent: (proof) => proof.signature === "scope-signature",
			settlement: () => false,
		},
		snapshot: create(BudgetLedgerSnapshotSchema, {
			identity: {
				tenantId: "tenant",
				budgetId: "hosting",
				periodId: "2026-01",
				policyRevision: "r1",
			},
			limitMicros: 3_000_000,
			observedAt: "2026-01-01T00:00:00Z",
			validUntil: end,
			providerAccounts: [
				{ providerAccountId: "account", limitMicros: 3_000_000 },
			],
		}),
	});
	const plan = {
		targetId: "yard",
		tenantId: "tenant",
		planDigest: `sha256:${"a".repeat(64)}`,
		operation: "deploy",
		evidenceRef: "inventory:1",
		resources: [
			{
				resourceId: "worker",
				providerId: "provider",
				providerAccountRef: "account",
				productId: "compute",
			},
		],
	};
	const authorize = (input: {
		requestDigest: string;
		inventoryHash: string;
		identity: BudgetIdentity;
	}) => ({
		gate: { effect: "allow" as const, reasons: [], events: [] },
		proof: create(IacUnpricedPolicyProofSchema, {
			requestDigest: input.requestDigest,
			inventoryHash: input.inventoryHash,
			identity: input.identity,
			policyHash: "policy:1",
			effect: "allow",
			evidenceRef: "unpriced-approval:1",
			obligationsSatisfied: true,
			observedAt: "2026-01-01T00:00:00Z",
			validUntil: end,
		}),
		scopeProof: create(IacUnpricedScopeProofSchema, {
			identity: input.identity,
			providerAccountIds: ["account"],
			authorityRef: "scope-authority",
			evidenceRef: "exclusive:1",
			ownershipEpoch: "epoch:1",
			observedAt: "2026-01-01T00:00:00Z",
			exclusiveUntilSettled: true,
			noSharedEntitlements: true,
			signature: "scope-signature",
		}),
	});
	return { authority, plan, authorize };
}

function setupAgreementScenario(opts: {
	status?: string;
	referenced?: boolean;
	missing?: "quantity" | "selector";
}) {
	const scenario = makeScenario({
		charges: [perUnitCharge("runtime", "minute", "0.25")],
		candidate: [workload("agreement-a", [usage("minute", "4", "minute")])],
	});
	const { state, catalog } = scenario;
	const agreement = state?.agreements[0];
	const product = catalog?.products[0];
	const card = catalog?.rateCards[0];
	const candidate = scenario.candidate[0];
	if (!state || !catalog || !agreement || !product || !card || !candidate)
		throw new Error("missing pricing fixture");
	state.tenantId = agreement.tenantId = "tenant";
	agreement.providerAccountRef = "account";
	agreement.productId = product.id = candidate.productRef = "compute";
	product.providerId = "provider";
	if (opts.status !== undefined) {
		agreement.status = opts.status;
		const active = clone(ProviderAgreementSchema, agreement);
		active.id = "agreement-b";
		active.status = "active";
		state.agreements.push(active);
		if (!opts.referenced) candidate.agreementRef = active.id;
	} else {
		const other = clone(ProviderAgreementSchema, agreement);
		other.id = "agreement-b";
		other.providerAccountRef = "other-account";
		for (const entry of other.rateSchedule) entry.rateCardId = "card-b";
		if (opts.missing === "selector") other.quantities.seat = "0";
		state.agreements.push(other);
		const otherCard = clone(RateCardSchema, card);
		otherCard.id = "card-b";
		const fixed = makeScenario({ charges: [fixedCharge("seat", "10")] }).catalog
			?.rateCards[0]?.charges[0];
		if (fixed?.variant.case !== "fixed" || !fixed.base)
			throw new Error("missing fixed charge fixture");
		fixed.variant.value.quantityDimension = "seat";
		if (opts.missing === "selector") fixed.base.selectors.region = "west";
		otherCard.charges.push(fixed);
		catalog.rateCards.push(otherCard);
	}
	rehashScenario(scenario);
	return scenario;
}

describe("policy-directed unpriced IaC admission", () => {
	it.each([
		["suspended", true],
		["trialing", false],
		["future-status", false],
	] as const)("does not turn an unavailable %s agreement into unpriced authorization", async (status, referenced) => {
		const { authority, plan, authorize } = fixture();
		try {
			const unpriced = vi.fn(authorize);
			const financial = createIacFinancialServices({
				authority,
				now: () => now,
				pricing: {
					modelId: "terms",
					revision: "1",
					scenario: setupAgreementScenario({ status, referenced }),
					bindings: [{ resourceId: "worker", candidateIndex: 0 }],
				},
				unpriced: { authorize: unpriced },
			});
			expect(financial.assess(plan)).toMatchObject({
				quote: { ok: false, code: "PRICING_AGREEMENT_UNAVAILABLE" },
				admissionPath: {
					kind: "unavailable",
					code: "PRICING_AGREEMENT_UNAVAILABLE",
				},
			});
			expect(await financial.admit("inactive-agreement", plan)).toMatchObject({
				status: "denied",
				code: "PRICING_AGREEMENT_UNAVAILABLE",
				budget: { evaluation: "unavailable", reservation: "not-created" },
			});
			expect(unpriced).not.toHaveBeenCalled();
			expect(authority.read(now).unboundedExposureCount).toBe(0);
		} finally {
			authority.close();
		}
	});

	it.each([
		"quantity",
		"selector",
	] as const)("does not turn a missing fixed %s into unpriced authorization", async (missing) => {
		const { authority, plan, authorize } = fixture();
		try {
			const unpriced = vi.fn(authorize);
			const financial = createIacFinancialServices({
				authority,
				now: () => now,
				pricing: {
					modelId: "terms",
					revision: "1",
					scenario: setupAgreementScenario({ missing }),
					bindings: [{ resourceId: "worker", candidateIndex: 0 }],
				},
				unpriced: { authorize: unpriced },
			});
			expect(financial.assess(plan)).toMatchObject({
				quote: { ok: false, code: "TARGET_PRICING_INCOMPLETE" },
				admissionPath: {
					kind: "unavailable",
					code: "TARGET_PRICING_INCOMPLETE",
				},
			});
			expect(await financial.admit("incomplete-fixed", plan)).toMatchObject({
				status: "denied",
				code: "TARGET_PRICING_INCOMPLETE",
				budget: { evaluation: "unavailable", reservation: "not-created" },
			});
			expect(unpriced).not.toHaveBeenCalled();
			expect(authority.read(now).unboundedExposureCount).toBe(0);
		} finally {
			authority.close();
		}
	});

	it("requires explicit unpriced policy for a destroy without a model", async () => {
		const { authority, plan, authorize } = fixture();
		try {
			plan.operation = "destroy";
			const financial = createIacFinancialServices({
				authority,
				now: () => now,
				unpriced: { authorize },
			});
			expect(financial.assess(plan)).toMatchObject({
				quote: { ok: false, code: "PRICING_MODEL_UNAVAILABLE" },
				admissionPath: { kind: "unpriced-policy" },
			});
			expect(await financial.admit("destroy-unpriced", plan)).toMatchObject({
				status: "admitted",
				budget: { evaluation: "bypassed", reservation: "held" },
				reservation: { unboundedExposure: true },
			});
			expect(authority.read(now).unboundedExposureCount).toBe(1);
		} finally {
			authority.close();
		}
	});

	it("pins the optional unpriced host and expectation across an in-flight authorization", async () => {
		const { authority, plan, authorize } = fixture();
		const { authority: alternate } = fixture();
		const originalPlan = structuredClone(plan);
		let entered = () => {};
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let release = () => {};
		const waiting = new Promise<void>((resolve) => {
			release = resolve;
		});
		const unpriced = {
			async authorize(input: Parameters<typeof authorize>[0]) {
				expect(this).not.toBe(unpriced);
				expect(Object.isFrozen(this)).toBe(true);
				entered();
				await waiting;
				expect(this.authorize).not.toBe(unpriced.authorize);
				return authorize(input);
			},
		};
		const options = {
			authority,
			now() {
				expect(this.authority).toBe(authority);
				expect(Object.isFrozen(this)).toBe(true);
				return now;
			},
			unpriced,
		};
		try {
			const financial = createIacFinancialServices(options);
			const assessment = financial.assess(plan);
			if (!assessment.inventoryHash) throw new Error("missing inventory hash");
			const expected = {
				kind: "unpriced" as const,
				targetId: plan.targetId,
				inventoryHash: assessment.inventoryHash,
			};
			const pending = financial.admit("captured-host", plan, expected);
			await started;
			options.authority = alternate;
			options.now = () => {
				throw new Error("substituted clock");
			};
			unpriced.authorize = async () => {
				throw new Error("substituted policy");
			};
			plan.targetId = "substituted";
			expected.inventoryHash = `sha256:${"f".repeat(64)}`;
			release();
			const admission = await pending;
			expect(admission).toMatchObject({
				status: "admitted",
				targetId: "yard",
				budget: { evaluation: "bypassed", reservation: "held" },
			});
			expect(authority.read(now).unboundedExposureCount).toBe(1);
			expect(alternate.read(now).unboundedExposureCount).toBe(0);
			expect(await financial.revalidate(admission, originalPlan)).toBe(true);
		} finally {
			release();
			authority.close();
			alternate.close();
		}
	});

	const hostileProxy = <T extends object>(value: T, onTrap: () => void) => {
		const fail = (): never => {
			onTrap();
			throw new Error("trap");
		};
		return new Proxy(value, {
			get: fail,
			getOwnPropertyDescriptor: fail,
			ownKeys: fail,
		});
	};
	const trapAccessor = <T extends object>(
		obj: T,
		key: string,
		onTrap: () => void,
	) =>
		Object.defineProperty({ ...obj }, key, {
			enumerable: true,
			get() {
				onTrap();
				throw new Error("trap");
			},
		});
	const noCallDeps = (onCall: () => void) => ({
		get authority() {
			onCall();
			throw new Error("authority");
		},
		now: () => {
			onCall();
			throw new Error("clock");
		},
		authorizeUnpriced: () => {
			onCall();
			throw new Error("policy");
		},
	});
	const deniedInvalid = {
		status: "denied",
		code: "REQUEST_INVALID",
		budget: { reservation: "not-created" },
	};

	it("rejects malformed unpriced expectations, inaccessible requests, and bad revalidation receipts before traps or authority calls", async () => {
		const { authority, plan } = fixture();
		let traps = 0;
		let calls = 0;
		try {
			const financial = createIacFinancialServices({
				authority,
				now: () => now,
				unpriced: {
					authorize: () => {
						calls++;
						throw new Error("policy");
					},
				},
			});
			const assessment = financial.assess(plan);
			if (!assessment.inventoryHash) throw new Error("missing inventory hash");
			const validExp = {
				kind: "unpriced",
				targetId: plan.targetId,
				inventoryHash: assessment.inventoryHash,
			};
			for (const expected of [
				hostileProxy(validExp, () => traps++),
				trapAccessor(validExp, "targetId", () => traps++),
				{ ...validExp, unknownPolicy: true },
				{ ...validExp, modelHash: "unexpected" },
				{ ...validExp, [Symbol("unknown")]: true },
			])
				expect(
					await financial.admit("bad-expectation", plan, expected as never),
				).toMatchObject(deniedInvalid);

			const inventory = createTargetPricingInventory({
				...plan,
				complete: true,
			});
			const pricing = targetPricingUnavailable("no model");
			const validReq = { requestId: "request", inventory, pricing };
			const deps = noCallDeps(() => calls++);
			for (const input of [
				null,
				hostileProxy(validReq, () => traps++),
				trapAccessor(validReq, "requestId", () => traps++),
				trapAccessor(validReq, "inventory", () => traps++),
				trapAccessor(validReq, "pricing", () => traps++),
				{ ...validReq, requestId: hostileProxy({}, () => traps++) },
				{ ...validReq, inventory: hostileProxy(inventory, () => traps++) },
				{ ...validReq, pricing: hostileProxy(pricing, () => traps++) },
				{
					...validReq,
					inventory: {
						...inventory,
						resources: [
							hostileProxy(inventory.resources[0] ?? {}, () => traps++),
						],
					},
				},
				{ ...validReq, ignoredPolicy: "allow" },
				{ ...validReq, [Symbol("ignoredPolicy")]: true },
				{ ...validReq, requestId: "a".repeat(5000) },
			])
				expect(
					await admitUnpricedIacTarget(input as never, deps as never),
				).toMatchObject(deniedInvalid);
			expect(traps).toBe(0);
			expect(calls).toBe(0);
			expect(authority.read(now).unboundedExposureCount).toBe(0);
		} finally {
			authority.close();
		}

		const { plan: revalidatePlan } = fixture();
		let revalTraps = 0;
		let revalCalls = 0;
		const countCall = () => {
			revalCalls++;
		};
		const revalService = createIacFinancialServices({
			authority: {
				revalidateUnbounded: () => {
					countCall();
					return true;
				},
				revalidatePriced: () => {
					countCall();
					return true;
				},
			} as never,
			now: () => {
				countCall();
				return now;
			},
		});
		const receipt = {
			requestId: "request",
			targetId: "yard",
			status: "admitted",
			requestDigest: `sha256:${"a".repeat(64)}`,
			inventoryHash: `sha256:${"b".repeat(64)}`,
		};
		for (const bad of [
			hostileProxy(receipt, () => revalTraps++),
			trapAccessor(receipt, "status", () => revalTraps++),
			{ ...receipt, budget: hostileProxy({}, () => revalTraps++) },
			{ ...receipt, reservation: hostileProxy({}, () => revalTraps++) },
		])
			expect(await revalService.revalidate(bad as never, revalidatePlan)).toBe(
				false,
			);
		expect(
			await revalService.revalidate(
				receipt,
				hostileProxy(revalidatePlan, () => revalTraps++) as never,
			),
		).toBe(false);
		expect(revalTraps).toBe(0);
		expect(revalCalls).toBe(0);
	});

	const defProp = <T extends object>(
		obj: T,
		k: string,
		desc: PropertyDescriptor,
	) => Object.defineProperty(obj, k, desc);
	const defVal = <T extends object, V>(obj: T, k: string, value: V) =>
		defProp(obj, k, { value, enumerable: true });

	it("rejects unknown fields, malformed models/unavailable states, unavailable pricing defaults, and captured-policy changes", async () => {
		const { plan } = fixture();
		for (const location of ["top-level", "resource"] as const) {
			const inventory = createTargetPricingInventory({
				...plan,
				complete: true,
			});
			const target =
				location === "top-level" ? inventory : inventory.resources[0];
			if (target === undefined) throw new Error("missing resource");
			defVal(target, "unknownScope", "additional account");
			let calls = 0;
			expect(
				await admitUnpricedIacTarget(
					{
						requestId: "request",
						inventory,
						pricing: targetPricingUnavailable("no model"),
					},
					noCallDeps(() => calls++) as never,
				),
			).toMatchObject({
				status: "denied",
				code: "TARGET_INVENTORY_INCOMPLETE",
				budget: { reservation: "not-created" },
			});
			expect(calls).toBe(0);
		}

		for (const kind of [
			"surcharge",
			"undefined",
			"sparse-array",
			"array-property",
		] as const) {
			const { authority, authorize } = fixture();
			const scenario = makeScenario({
				charges: [perUnitCharge("runtime", "minute", "0.25")],
				candidate: [workload("agreement", [usage("minute", "4", "minute")])],
			});
			const charges = scenario.catalog?.rateCards[0]?.charges;
			const charge = charges?.[0];
			if (!charges || !charge) throw new Error("charge missing");
			if (kind === "surcharge") defVal(charge, "surcharge", "100");
			if (kind === "undefined") defVal(charge, "unknown", undefined);
			if (kind === "sparse-array") charges.length = 2;
			if (kind === "array-property") defVal(charges, "extra", "fee");
			let calls = 0;
			expect(() =>
				createIacFinancialServices({
					authority,
					now: () => now,
					pricing: {
						modelId: "terms",
						revision: "1",
						scenario,
						bindings: [{ resourceId: "worker", candidateIndex: 0 }],
					},
					unpriced: {
						authorize: (input) => {
							calls++;
							return authorize(input);
						},
					},
				}),
			).toThrow();
			expect([calls, authority.read(now).unboundedExposureCount]).toEqual([
				0, 0,
			]);
			authority.close();
		}

		const fBad = fixture();
		const badPricing = targetPricingUnavailable("no model");
		if (badPricing.state.case !== "unavailable")
			throw new Error("unavailable missing");
		defVal(badPricing.state.value, "fee", "100");
		let badCalls = 0;
		expect(
			await admitUnpricedIacTarget(
				{
					requestId: "bad",
					inventory: createTargetPricingInventory({
						...fBad.plan,
						complete: true,
					}),
					pricing: badPricing,
				},
				{
					authority: fBad.authority,
					now: () => now,
					authorizeUnpriced: (input) => {
						badCalls++;
						return fBad.authorize(input);
					},
				},
			),
		).toMatchObject({
			status: "denied",
			code: "PRICING_INPUT_INVALID",
			budget: { reservation: "not-created" },
		});
		expect([badCalls, fBad.authority.read(now).unboundedExposureCount]).toEqual(
			[0, 0],
		);
		fBad.authority.close();

		const fDef = fixture();
		const defSvc = createIacFinancialServices({
			authority: fDef.authority,
			now: () => now,
		});
		expect(defSvc.assess(fDef.plan)).toMatchObject({
			quote: { ok: false, code: "PRICING_MODEL_UNAVAILABLE" },
			budget: { evaluation: "not-evaluated", reservation: "not-created" },
			admissionPath: { kind: "unavailable", code: "PRICING_MODEL_UNAVAILABLE" },
			providerCoverage: {
				basis: "declared-inventory",
				providers: [
					{
						providerId: "provider",
						status: "unavailable",
						resources: [{ resourceId: "worker", binding: "unavailable" }],
					},
				],
			},
		});
		expect(await defSvc.admit("attempt", fDef.plan)).toMatchObject({
			status: "denied",
			code: "PRICING_MODEL_UNAVAILABLE",
			budget: { evaluation: "unavailable", reservation: "not-created" },
		});
		expect(fDef.authority.read(now).unboundedExposureCount).toBe(0);
		fDef.authority.close();

		const fCap = fixture();
		const withPol = {
			authority: fCap.authority,
			now: () => now,
			unpriced: { authorize: fCap.authorize },
		};
		const captured = createIacFinancialServices(withPol);
		Reflect.deleteProperty(withPol, "unpriced");
		let reads = 0;
		defProp(withPol, "unpriced", {
			get() {
				reads++;
				throw new Error("substituted unpriced policy");
			},
		});
		expect(captured.assess(fCap.plan).admissionPath).toEqual({
			kind: "unpriced-policy",
			budget: "bypassed-if-authorized",
		});
		expect(await captured.admit("captured-policy", fCap.plan)).toMatchObject({
			status: "admitted",
			budget: { evaluation: "bypassed", reservation: "held" },
		});
		const noPol = { authority: fCap.authority, now: () => now };
		const denied = createIacFinancialServices(noPol);
		defProp(noPol, "unpriced", {
			get() {
				reads++;
				return { authorize: fCap.authorize };
			},
		});
		expect(denied.assess(fCap.plan).admissionPath).toEqual({
			kind: "unavailable",
			code: "PRICING_MODEL_UNAVAILABLE",
		});
		expect(await denied.admit("added-policy", fCap.plan)).toMatchObject({
			status: "denied",
			code: "PRICING_MODEL_UNAVAILABLE",
			budget: { reservation: "not-created" },
		});
		expect(reads).toBe(0);
		fCap.authority.close();
	});

	it("handles durable unpriced admit/revalidate, malformed decisions, policy revisions, races, and ack loss", async () => {
		const f1 = fixture();
		const svc1 = createIacFinancialServices({
			authority: f1.authority,
			now: () => now,
			unpriced: { authorize: f1.authorize },
		});
		expect(svc1.assess(f1.plan)).toMatchObject({
			budget: { evaluation: "not-evaluated", reservation: "not-created" },
			admissionPath: {
				kind: "unpriced-policy",
				budget: "bypassed-if-authorized",
			},
		});
		const adm = await svc1.admit("attempt", f1.plan);
		expect(adm).toMatchObject({
			requestId: "attempt",
			targetId: "yard",
			status: "admitted",
			budget: { evaluation: "bypassed", reservation: "held" },
			reservation: {
				reservationId: "iac:attempt",
				unboundedExposure: true,
				quoteId: "",
			},
		});
		expect(adm.inventoryHash).toMatch(/^sha256:[a-f0-9]{64}$/u);
		expect(adm.requestDigest).toMatch(/^sha256:[a-f0-9]{64}$/u);
		expect([adm.modelHash, adm.quoteHash, adm.quote]).toEqual([
			"",
			"",
			undefined,
		]);
		expect(f1.authority.read(now).unboundedExposureCount).toBe(1);
		expect(await svc1.revalidate(adm, f1.plan)).toBe(true);
		for (const v of [
			false,
			undefined,
			null,
			"true",
			1,
			{},
			Promise.resolve("true"),
		]) {
			const bad = createIacFinancialServices({
				authority: { ...f1.authority, revalidateUnbounded: () => v as never },
				now: () => now,
				unpriced: { authorize: f1.authorize },
			});
			expect(await bad.revalidate(adm, f1.plan)).toBe(false);
		}
		expect(
			await svc1.revalidate(adm, {
				...f1.plan,
				planDigest: `sha256:${"f".repeat(64)}`,
			}),
		).toBe(false);
		expect(await svc1.admit("attempt", f1.plan)).toMatchObject({
			status: "replay",
			code: "EXECUTION_ALREADY_CLAIMED",
			budget: { evaluation: "bypassed", reservation: "held" },
		});
		const structural = structuredClone(adm);
		const sp = structural.unpricedPolicyProof;
		const ss = structural.reservation?.unpricedScopeProof;
		if (!sp?.identity || !ss?.identity) throw new Error("missing proof");
		for (const v of [sp, sp.identity, ss, ss.identity])
			Reflect.deleteProperty(v, "$typeName");
		expect(await svc1.revalidate(structural, f1.plan)).toBe(true);
		const spy = vi.spyOn(f1.authority, "revalidateUnbounded");
		for (const target of [
			"policy",
			"policy-identity",
			"scope",
			"scope-identity",
		] as const) {
			const tampered = structuredClone(adm);
			const p = tampered.unpricedPolicyProof;
			const s = tampered.reservation?.unpricedScopeProof;
			if (!p?.identity || !s?.identity) throw new Error("missing proof");
			const obj =
				target === "policy"
					? p
					: target === "policy-identity"
						? p.identity
						: target === "scope"
							? s
							: s.identity;
			defVal(obj, "unknownObligation", "must not disappear");
			expect(await svc1.revalidate(tampered, f1.plan)).toBe(false);
		}
		expect(spy).not.toHaveBeenCalled();
		const updated = f1.authority.read(now);
		if (!updated.identity) throw new Error("identity missing");
		updated.identity.policyRevision = "r2";
		f1.authority.configure(updated, updated.seq, now);
		expect(await svc1.revalidate(adm, f1.plan)).toBe(false);
		f1.authority.close();

		for (const kind of [
			"missing-gate",
			"missing-reasons",
			"unknown-gate",
			"unknown-decision",
			"non-json-event",
			"truthy-obligation",
			"unknown-proof",
			"unknown-scope",
			"accessor",
			"deny",
			"approval",
			"missing-obligations",
			"wrong-inventory",
			"expired",
		] as const) {
			const fx = fixture();
			let getters = 0;
			const svc = createIacFinancialServices({
				authority: fx.authority,
				now: () => now,
				unpriced: {
					authorize: async (input) => {
						const d = fx.authorize(input);
						if (kind === "missing-gate")
							defProp(d, "gate", { value: undefined });
						if (kind === "missing-reasons")
							defProp(d.gate, "reasons", { value: undefined });
						if (kind === "unknown-gate")
							defVal(d.gate, "condition", "unfulfilled");
						if (kind === "unknown-decision") defVal(d, "condition", undefined);
						if (kind === "non-json-event") {
							const ev = {};
							defVal(ev, "future", undefined);
							defProp(d.gate, "events", { value: [ev] });
						}
						if (kind === "truthy-obligation")
							defProp(d.proof, "obligationsSatisfied", { value: "yes" });
						if (kind === "unknown-proof")
							defVal(d.proof, "unfulfilledObligation", true);
						if (kind === "unknown-scope")
							defVal(d.scopeProof, "sharedAccount", true);
						if (kind === "accessor")
							defProp(d, "proof", {
								enumerable: true,
								get: () => {
									getters++;
									return undefined;
								},
							});
						if (kind === "deny") d.proof.effect = "deny";
						if (kind === "approval") d.proof.effect = "require-approval";
						if (kind === "missing-obligations")
							d.proof.obligationsSatisfied = false;
						if (kind === "wrong-inventory")
							d.proof.inventoryHash = `sha256:${"f".repeat(64)}`;
						if (kind === "expired") d.proof.validUntil = now;
						return d;
					},
				},
			});
			expect((await svc.admit("bad-policy", fx.plan)).status).toBe("denied");
			expect([getters, fx.authority.read(now).unboundedExposureCount]).toEqual([
				0, 0,
			]);
			fx.authority.close();
		}

		const fRace = fixture();
		const conc = await Promise.all([
			createIacFinancialServices({
				authority: fRace.authority,
				now: () => now,
				unpriced: { authorize: fRace.authorize },
			}).admit("attempt", fRace.plan),
			createIacFinancialServices({
				authority: fRace.authority,
				now: () => now,
				unpriced: { authorize: fRace.authorize },
			}).admit("attempt", fRace.plan),
		]);
		expect(conc.filter((d) => d.status === "admitted")).toHaveLength(1);
		expect(conc.filter((d) => d.status !== "admitted")[0]?.status).toMatch(
			/^(replay|uncertain)$/u,
		);
		expect(fRace.authority.read(now).unboundedExposureCount).toBe(1);
		fRace.authority.close();

		const fLost = fixture();
		expect(
			await createIacFinancialServices({
				authority: {
					...fLost.authority,
					reserveUnbounded(input) {
						fLost.authority.reserveUnbounded(input);
						throw new Error("lost acknowledgment");
					},
				},
				now: () => now,
				unpriced: { authorize: fLost.authorize },
			}).admit("attempt", fLost.plan),
		).toMatchObject({
			status: "uncertain",
			code: "UNPRICED_RESERVATION_OUTCOME_UNKNOWN",
			budget: { evaluation: "unavailable", reservation: "unknown" },
		});
		expect(fLost.authority.lookup("iac:attempt")?.executionDigest).toBe("");
		let called = false;
		expect(
			await createIacFinancialServices({
				authority: fLost.authority,
				now: () => now,
				unpriced: {
					authorize: (i) => {
						called = true;
						return fLost.authorize(i);
					},
				},
			}).admit("attempt", fLost.plan, {
				targetId: "yard",
				inventoryHash: `sha256:${"1".repeat(64)}`,
				modelHash: `sha256:${"2".repeat(64)}`,
				quoteHash: `sha256:${"3".repeat(64)}`,
			}),
		).toMatchObject({ status: "denied", code: "ROUTING_QUOTE_CHANGED" });
		expect(called).toBe(false);
		fLost.authority.close();
	});
});
