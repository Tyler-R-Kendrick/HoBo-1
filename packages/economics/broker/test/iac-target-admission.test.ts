import { clone, create, fromBinary, toBinary } from "@bufbuild/protobuf";
import {
	QuoteScenarioSchema,
	quoteTargetPricing,
	targetPricingUnavailable,
} from "@hobo/economics-pricing";
import { describe, expect, it, vi } from "vitest";
import {
	commitmentState,
	creditState,
	fixedCharge,
	makeScenario,
	perUnitCharge,
	rehashScenario,
	usage,
	workload,
} from "../../pricing/test/fixtures.js";
import {
	admitIacTarget,
	createIacFinancialServices,
	EntitlementClaimSchema,
	IacTargetLiabilityEvidenceSchema,
} from "../src/index.js";
import {
	expectDeniedUnreserved,
	hostileProxy,
	IAC_NOW,
	makePricedFixture,
	makeSha,
	toFinancialPlan,
	withIacLedger,
} from "./support/iac-fixtures.js";

function modelState(pricing: ReturnType<typeof makePricedFixture>["pricing"]) {
	if (pricing.state.case !== "model" || !pricing.state.value.scenario)
		throw new Error("missing model fixture");
	return pricing.state.value;
}

function makeBindings(model: ReturnType<typeof modelState>) {
	return model.bindings.map((b) => {
		if (b.candidateIndex === undefined) throw new Error("binding missing");
		return { resourceId: b.resourceId, candidateIndex: b.candidateIndex };
	});
}

function defProp<T extends object>(
	target: T,
	key: string,
	desc: PropertyDescriptor,
) {
	Object.defineProperty(target, key, desc);
}

function defVal<T extends object, V>(target: T, key: string, value: V) {
	defProp(target, key, { value, enumerable: true });
}

function bindQuoted(
	inventory: ReturnType<typeof makePricedFixture>["inventory"],
	pricing: ReturnType<typeof makePricedFixture>["pricing"],
	evidence: ReturnType<typeof makePricedFixture>["evidence"],
) {
	const priced = quoteTargetPricing(inventory, pricing);
	if (!priced.ok) throw new Error(priced.reason);
	evidence.inventoryHash = priced.inventoryHash;
	evidence.modelHash = priced.modelHash;
	evidence.quoteHash = priced.quote.quoteHash;
	return priced;
}

const DEFAULT_BINDINGS = [{ resourceId: "resource-a", candidateIndex: 0 }];

describe("provider-neutral IaC target budget admission", () => {
	it("reserves a verified liability bound for a fixed-only developer model", async () => {
		await withIacLedger({}, async (ledger, deps) => {
			const { inventory, evidence } = makePricedFixture();
			const scenario = makeScenario({
				charges: [fixedCharge("instance", "1")],
				meters: [],
				candidate: [workload("agreement-a", [])],
			});
			const charge = scenario.catalog?.rateCards[0]?.charges[0];
			const agreement = scenario.state?.agreements[0];
			const candidate = scenario.candidate[0];
			if (charge?.variant.case !== "fixed" || !agreement || !candidate)
				throw new Error("fixed fixture incomplete");
			charge.variant.value.quantityDimension = "instance";
			agreement.quantities.instance = "0";
			candidate.quantities.instance = "1";
			rehashScenario(scenario);
			const verifyLiability = vi.fn(deps.verifyLiability);
			const authorize = vi.fn(deps.authorize);
			const financial = createIacFinancialServices({
				...deps,
				verifyLiability,
				authorize,
				pricing: {
					modelId: "fixed-terms",
					revision: "1",
					scenario,
					bindings: DEFAULT_BINDINGS,
				},
				issueLiability: ({ priced }) =>
					Object.assign(evidence, {
						inventoryHash: priced.inventoryHash,
						modelHash: priced.modelHash,
						quoteHash: priced.quote.quoteHash,
					}),
			});
			const plan = toFinancialPlan(inventory);
			expect(financial.assess(plan)).toMatchObject({
				quote: {
					ok: true,
					quote: { incremental: { billed: { decimal: "1", currency: "USD" } } },
				},
				admissionPath: { kind: "bounded-budget" },
				budget: { evaluation: "not-evaluated", reservation: "not-created" },
			});
			expect(await financial.admit("fixed-priced", plan)).toMatchObject({
				status: "admitted",
				budget: { evaluation: "allowed", reservation: "held" },
			});
			expect(verifyLiability).toHaveBeenCalledOnce();
			expect(authorize).toHaveBeenCalledOnce();
			expect(ledger.read(IAC_NOW).reservedMicros).toBe(1_500_000);
		});
	});

	it.each([
		["missing declaration", "INCOMPLETE_FINANCIAL_STATE"],
		["cancellation", "PRICING_MODEL_UNSUPPORTED"],
		["placement action", "PRICING_MODEL_UNSUPPORTED"],
		["missing binding", "TARGET_PRICING_INCOMPLETE"],
		["placement-on-destroy", "PRICING_MODEL_UNSUPPORTED"],
	] as const)("does not bypass destroy validation with %s", async (kind, code) => {
		await withIacLedger({}, async (ledger, deps) => {
			const { inventory, pricing, evidence } = makePricedFixture();
			const baseScenario = modelState(pricing).scenario;
			if (!baseScenario) throw new Error("missing scenario");
			const scenario = clone(QuoteScenarioSchema, baseScenario);
			if (kind !== "placement-on-destroy") {
				scenario.action = kind === "placement action" ? "place" : "destroy";
				if (kind !== "missing declaration")
					scenario.destroyCancelsAgreement = kind === "cancellation";
			}
			const issueLiability = vi.fn(() => evidence);
			const authorizeUnpriced = vi.fn(() => {
				throw new Error("unexpected unpriced bypass");
			});
			const modelConfig = {
				modelId: "destroy-terms",
				revision: "1",
				scenario,
				bindings: kind === "missing binding" ? [] : DEFAULT_BINDINGS,
			};
			const baseCfg = {
				...deps,
				issueLiability,
				unpriced: { authorize: authorizeUnpriced },
			};
			const financial =
				kind === "placement-on-destroy"
					? createIacFinancialServices({ ...baseCfg, pricing: modelConfig })
					: createIacFinancialServices({
							...baseCfg,
							destroyPricing: modelConfig,
						});
			const plan = {
				...toFinancialPlan(inventory),
				operation: "destroy" as const,
			};
			expect(financial.assess(plan)).toMatchObject({
				quote: { ok: false, code },
				admissionPath: { kind: "unavailable", code },
				budget: { evaluation: "not-evaluated", reservation: "not-created" },
			});
			expectDeniedUnreserved(
				await financial.admit(`bad-destroy-${kind}`, plan),
				code,
				ledger,
			);
			expect(issueLiability).not.toHaveBeenCalled();
			expect(authorizeUnpriced).not.toHaveBeenCalled();
		});
	});

	it("uses an independently declared destroy model and admits its bound quote", async () => {
		await withIacLedger({}, async (ledger, deps) => {
			const { inventory, pricing, evidence } = makePricedFixture();
			const scenario = modelState(pricing).scenario;
			if (!scenario) throw new Error("missing scenario");
			const destroyScenario = clone(QuoteScenarioSchema, scenario);
			destroyScenario.action = "destroy";
			destroyScenario.destroyCancelsAgreement = false;
			const financial = createIacFinancialServices({
				...deps,
				issueLiability: () => evidence,
				pricing: {
					modelId: "terms",
					revision: "1",
					scenario,
					bindings: DEFAULT_BINDINGS,
				},
				destroyPricing: {
					modelId: "destroy-terms",
					revision: "2",
					scenario: destroyScenario,
					bindings: DEFAULT_BINDINGS,
				},
			});
			destroyScenario.destroyCancelsAgreement = true;
			const deployPlan = toFinancialPlan(inventory);
			const destroyPlan = { ...deployPlan, operation: "destroy" as const };
			expect(financial.assess(deployPlan)).toMatchObject({
				quote: { ok: true, modelId: "terms" },
			});
			const assessed = financial.assess(destroyPlan);
			expect(assessed).toMatchObject({
				quote: { ok: true, modelId: "destroy-terms", revision: "2" },
				admissionPath: { kind: "bounded-budget" },
			});
			if (!assessed.quote.ok) throw new Error("destroy quote missing");
			Object.assign(evidence, {
				inventoryHash: assessed.quote.inventoryHash,
				modelHash: assessed.quote.modelHash,
				quoteHash: assessed.quote.quote.quoteHash,
			});
			expect(
				await financial.admit("destroy-priced", destroyPlan),
			).toMatchObject({
				status: "admitted",
				budget: { evaluation: "allowed", reservation: "held" },
			});
			expect(ledger.read(IAC_NOW).reservedMicros).toBe(1_500_000);
		});
	});

	it.each([
		"migrate",
		"cancel",
		"rebalance",
		"place-removal",
		"place-source",
		"dispatch-removal",
		"dispatch-source",
	] as const)("denies unsupported %s pricing before liability or budget admission", async (action) => {
		await withIacLedger({}, async (ledger, deps) => {
			const { inventory, pricing, evidence } = makePricedFixture();
			const scenario = modelState(pricing).scenario;
			if (!scenario) throw new Error("missing scenario");
			scenario.action = action.startsWith("place-")
				? "place"
				: action.startsWith("dispatch-")
					? "dispatch"
					: action;
			if (action.endsWith("-removal")) {
				const candidate = scenario.candidate[0];
				if (!candidate) throw new Error("missing candidate fixture");
				scenario.baseline = [structuredClone(candidate)];
				candidate.direction = "remove";
			}
			if (action.endsWith("-source"))
				scenario.sourceProviderAgreementIds = ["agreement-a"];
			if (!scenario.options) throw new Error("missing options fixture");
			scenario.options.allowCancellation = true;
			const verify = vi.fn(deps.verifyLiability);
			const authorize = vi.fn(deps.authorize);
			expectDeniedUnreserved(
				await admitIacTarget(
					{ requestId: `unsupported-${action}`, inventory, pricing, evidence },
					{ ...deps, verifyLiability: verify, authorize },
				),
				"PRICING_MODEL_UNSUPPORTED",
				ledger,
			);
			const financial = createIacFinancialServices({
				...deps,
				verifyLiability: verify,
				authorize,
				issueLiability: () => evidence,
				pricing: {
					modelId: "terms",
					revision: "1",
					scenario,
					bindings: DEFAULT_BINDINGS,
				},
			});
			expectDeniedUnreserved(
				await financial.admit(`service-${action}`, toFinancialPlan(inventory)),
				"PRICING_MODEL_UNSUPPORTED",
				ledger,
			);
			expect(verify).not.toHaveBeenCalled();
			expect(authorize).not.toHaveBeenCalled();
		});
	});

	it.each([
		["cross-currency-basis", "CROSS_CURRENCY"],
		["invalid-credit", "INVALID_PRICING_INPUT"],
		["duplicate-credit", "INVALID_PRICING_INPUT"],
		["claim-mismatch", "LIABILITY_EVIDENCE_INVALID"],
		["no-settlement-trust", "budget.settlement-unavailable"],
		["unknown-pricing", "PRICING_MODEL_UNAVAILABLE"],
		["bad-model", "PRICING_MODEL_INVALID"],
		["wrong-plan", "LIABILITY_EVIDENCE_INVALID"],
		["expired-evidence", "LIABILITY_EVIDENCE_INVALID"],
		["unverified", "LIABILITY_EVIDENCE_UNVERIFIED"],
		["too-small", "LIABILITY_EVIDENCE_INVALID"],
		["require-approval", "POLICY_NOT_ALLOWED"],
		["empty-proof-digest", "POLICY_NOT_ALLOWED"],
		["foreign-proof-digest", "POLICY_NOT_ALLOWED"],
		["budget-exhausted", "provider.exhausted"],
		["verifier-offline", "LIABILITY_VERIFIER_UNAVAILABLE"],
	] as const)("denies %s with %s without creating a hold", async (kind, code) => {
		await withIacLedger(
			{
				limit: kind === "budget-exhausted" ? 1_000_000 : 3_000_000,
				settlementTrust: kind !== "no-settlement-trust",
				entitlementIds: kind === "claim-mismatch" ? ["commitment-a"] : [],
			},
			async (ledger, deps) => {
				const request = { requestId: `deny-${kind}`, ...makePricedFixture() };
				const model = modelState(request.pricing);
				if (kind === "cross-currency-basis") {
					const s = makeScenario({
						charges: [perUnitCharge("runtime", "minute", "1")],
						candidate: [
							workload("agreement-a", [usage("minute", "4", "minute")]),
						],
						credits: [creditState("credit-a", "acquisition", 0)],
					});
					const basis = s.state?.credits[0]?.remainingBasis;
					if (!basis) throw new Error("missing basis");
					basis.currency = "EUR";
					rehashScenario(s);
					model.scenario = s;
				} else if (kind === "invalid-credit") {
					const s = makeScenario({
						charges: [perUnitCharge("runtime", "minute", "1")],
						candidate: [
							workload("agreement-a", [usage("minute", "4", "minute")]),
						],
						credits: [creditState("credit-a", "zero", 0)],
					});
					const face = s.state?.credits[0]?.grant?.faceValue?.value;
					if (face?.case !== "money") throw new Error("missing face");
					face.value.decimal = "-1";
					rehashScenario(s);
					model.scenario = s;
				} else if (kind === "duplicate-credit") {
					model.scenario = makeScenario({
						charges: [perUnitCharge("runtime", "minute", "1")],
						candidate: [
							workload("agreement-a", [usage("minute", "15", "minute")]),
						],
						credits: [
							creditState("shared", "zero", 0),
							creditState("shared", "zero", 0),
						],
					});
				} else if (kind === "claim-mismatch") {
					model.scenario = makeScenario({
						charges: [perUnitCharge("runtime", "minute", "1")],
						candidate: [
							workload("agreement-a", [usage("minute", "4", "minute")]),
						],
						commitments: [commitmentState()],
					});
					bindQuoted(request.inventory, request.pricing, request.evidence);
					request.evidence.entitlementClaims = [
						create(EntitlementClaimSchema, {
							bucketId: "commitment-a",
							kind: "commitment",
							unit: "USD.micros",
							units: 3_999_999,
						}),
					];
				} else if (kind === "unknown-pricing") {
					request.pricing = targetPricingUnavailable("no pricing model");
				} else if (kind === "bad-model") {
					const charge = model.scenario?.catalog?.rateCards[0]?.charges[0];
					if (!charge) throw new Error("charge missing");
					defVal(charge, "surcharge", "100");
				} else if (kind === "wrong-plan")
					request.evidence.planDigest = makeSha("b");
				else if (kind === "expired-evidence")
					request.evidence.validUntil = IAC_NOW;
				else if (kind === "too-small") request.evidence.maximumMicrosExact = 1n;
				else if (kind === "unverified")
					deps.verifyLiability = async () => false;
				else if (kind === "verifier-offline")
					deps.verifyLiability = async () => {
						throw new Error("offline");
					};
				else if (kind === "require-approval") {
					const allow = deps.authorize;
					deps.authorize = async (input) => {
						const r = await allow(input);
						return { ...r, gate: { ...r.gate, effect: "require-approval" } };
					};
				} else if (
					kind === "empty-proof-digest" ||
					kind === "foreign-proof-digest"
				) {
					const allow = deps.authorize;
					deps.authorize = async (input) => {
						const r = await allow(input);
						return {
							...r,
							proof: {
								...r.proof,
								quoteDigest:
									kind === "empty-proof-digest" ? "" : "a".repeat(64),
							},
						};
					};
				}
				expectDeniedUnreserved(
					await admitIacTarget(request, deps),
					code,
					ledger,
				);
			},
		);
	});

	it("reserves spend commitments, ordered incremental credits, and mixed-case joint accounts", async () => {
		await withIacLedger(
			{
				limit: 10_000_000,
				accountIds: ["account-a", "Z-account", "a-account"],
				entitlementIds: ["commitment-a", "Z-credit", "a-credit"],
			},
			async (ledger, deps) => {
				const { inventory, pricing, evidence } = makePricedFixture();
				modelState(pricing).scenario = makeScenario({
					charges: [perUnitCharge("runtime", "minute", "1")],
					candidate: [
						workload("agreement-a", [usage("minute", "4", "minute")]),
					],
					commitments: [commitmentState()],
				});
				bindQuoted(inventory, pricing, evidence);
				evidence.entitlementClaims = [
					create(EntitlementClaimSchema, {
						bucketId: "commitment-a",
						kind: "commitment",
						unit: "USD.micros",
						units: 4_000_000,
					}),
				];
				expect(
					await admitIacTarget(
						{ requestId: "commitment-units", inventory, pricing, evidence },
						deps,
					),
				).toMatchObject({
					status: "admitted",
					budget: { reservation: "held" },
				});
				expect(ledger.read(IAC_NOW).entitlements).toEqual(
					expect.arrayContaining([
						expect.objectContaining({
							bucketId: "commitment-a",
							unit: "USD.micros",
							reservedUnits: 4_000_000,
						}),
					]),
				);

				const cFix = makePricedFixture();
				modelState(cFix.pricing).scenario = makeScenario({
					charges: [perUnitCharge("runtime", "minute", "1")],
					baseline: [workload("agreement-a", [usage("minute", "5", "minute")])],
					candidate: [
						workload("agreement-a", [usage("minute", "10", "minute")]),
					],
					credits: [
						creditState("Z-credit", "zero", 0),
						creditState("a-credit", "acquisition", 0),
					],
				});
				bindQuoted(cFix.inventory, cFix.pricing, cFix.evidence);
				cFix.evidence.entitlementClaims = [
					create(EntitlementClaimSchema, {
						bucketId: "a-credit",
						kind: "credit",
						unit: "USD.micros",
						units: 5_000_000,
					}),
					create(EntitlementClaimSchema, {
						bucketId: "Z-credit",
						kind: "credit",
						unit: "USD.micros",
						units: 5_000_000,
					}),
				];
				expect(
					await admitIacTarget({ requestId: "credit-order", ...cFix }, deps),
				).toMatchObject({ status: "admitted" });

				for (const reverse of [false, true]) {
					const mFix = makePricedFixture();
					const mModel = modelState(mFix.pricing);
					const mScenario = mModel.scenario;
					const agreement = mScenario?.state?.agreements[0];
					const first = mScenario?.candidate[0];
					const resource = mFix.inventory.resources[0];
					const liability = mFix.evidence.providerAccounts[0];
					if (
						!mScenario?.state ||
						!agreement ||
						!first ||
						!resource ||
						!liability
					)
						throw new Error("missing fixture");
					agreement.providerAccountRef = resource.providerAccountRef =
						"Z-account";
					mScenario.state.agreements.push({
						...agreement,
						id: "agreement-b",
						providerAccountRef: "a-account",
					});
					mScenario.candidate.push({ ...first, agreementRef: "agreement-b" });
					mFix.inventory.resources.push({
						...resource,
						resourceId: "resource-b",
						providerAccountRef: "a-account",
					});
					mModel.bindings.push({
						$typeName: "hobo.pricing.TargetPricingBinding",
						resourceId: "resource-b",
						candidateIndex: 1,
					});
					rehashScenario(mScenario);
					bindQuoted(mFix.inventory, mFix.pricing, mFix.evidence);
					mFix.evidence.maximumMicrosExact = 2_500_000n;
					mFix.evidence.providerAccounts = [
						{
							...liability,
							providerAccountId: "Z-account",
							liabilityMicros: 1_250_000,
						},
						{
							...liability,
							providerAccountId: "a-account",
							liabilityMicros: 1_250_000,
						},
					];
					if (reverse) mFix.evidence.providerAccounts.reverse();
					expect(
						await admitIacTarget(
							{ requestId: `joint-${reverse}`, ...mFix },
							deps,
						),
					).toMatchObject({ status: "admitted" });
				}
			},
		);
	});

	it("pins captured host capabilities, detaches receivers, and ignores post-construction additions", async () => {
		await withIacLedger({ limit: 10_000_000 }, async (ledger, deps) => {
			await withIacLedger({}, async (alternate) => {
				const { inventory, pricing, evidence } = makePricedFixture();
				const scenario = modelState(pricing).scenario;
				if (!scenario) throw new Error("missing scenario");
				for (const key of [
					"issueLiability",
					"authorize",
					"verifyLiability",
				] as const) {
					const options = {
						...deps,
						issueLiability: () => evidence,
						pricing: {
							modelId: "terms",
							revision: "1",
							scenario,
							bindings: DEFAULT_BINDINGS,
						},
					};
					const financial = createIacFinancialServices(options);
					let reads = 0;
					defProp(options, key, {
						get() {
							reads++;
							throw new Error("substituted capability");
						},
					});
					expect(
						await financial.admit(
							`captured-${key}`,
							toFinancialPlan(inventory),
						),
					).toMatchObject({ status: "admitted" });
					expect(reads).toBe(0);
				}

				await withIacLedger({}, async (freshLedger, freshDeps) => {
					const incompleteOpts = {
						authority: freshLedger,
						now: () => IAC_NOW,
						pricing: {
							modelId: "terms",
							revision: "1",
							scenario,
							bindings: DEFAULT_BINDINGS,
						},
					};
					const incomplete = createIacFinancialServices(incompleteOpts);
					Object.assign(incompleteOpts, freshDeps, {
						issueLiability: () => evidence,
					});
					expect(
						incomplete.assess(toFinancialPlan(inventory)).admissionPath,
					).toEqual({
						kind: "unavailable",
						code: "FINANCIAL_CONFIGURATION_INCOMPLETE",
					});
					expectDeniedUnreserved(
						await incomplete.admit(
							"added-capabilities",
							toFinancialPlan(inventory),
						),
						"FINANCIAL_CONFIGURATION_INCOMPLETE",
						freshLedger,
					);
				});

				let traps = 0;
				const calls: string[] = [];
				let entered = () => {};
				const started = new Promise<void>((r) => {
					entered = r;
				});
				let release = () => {};
				const waiting = new Promise<void>((r) => {
					release = r;
				});
				const pinnedOpts = {
					authority: ledger,
					now() {
						expect(this).not.toBe(pinnedOpts);
						expect(Object.isFrozen(this)).toBe(true);
						calls.push("now");
						return IAC_NOW;
					},
					verifyLiability() {
						expect(this.authority).toBe(ledger);
						calls.push("verify");
						return true;
					},
					authorize(input: Parameters<typeof deps.authorize>[0]) {
						calls.push("policy");
						return deps.authorize(input);
					},
					async issueLiability() {
						calls.push("issue");
						entered();
						await waiting;
						expect(Object.isFrozen(this.pricing.bindings)).toBe(true);
						return evidence;
					},
					pricing: {
						modelId: "terms",
						revision: "1",
						scenario,
						bindings: DEFAULT_BINDINGS,
					},
				};
				for (const cb of [
					pinnedOpts.now,
					pinnedOpts.verifyLiability,
					pinnedOpts.authorize,
					pinnedOpts.issueLiability,
				])
					for (const k of ["call", "bind"])
						defProp(cb, k, {
							get() {
								traps++;
								throw new Error("trap");
							},
						});
				const pinnedSvc = createIacFinancialServices(pinnedOpts);
				const pending = pinnedSvc.admit("pinned", toFinancialPlan(inventory));
				await started;
				pinnedOpts.authority = alternate;
				pinnedOpts.now = () => {
					throw new Error("substituted clock");
				};
				release();
				expect((await pending).status).toBe("admitted");
				expect(alternate.read(IAC_NOW).reservedMicros).toBe(0);
				expect(calls).toEqual(
					expect.arrayContaining(["issue", "now", "verify", "policy"]),
				);
				expect(traps).toBe(0);
			});
		});
	});

	it.each([
		"settlement",
		"liability",
	] as const)("discloses pending budget evaluation when %s trust refuses admission", async (missing) => {
		await withIacLedger(
			{ settlementTrust: missing !== "settlement" },
			async (ledger, deps) => {
				const { inventory, pricing, evidence } = makePricedFixture();
				const scenario = modelState(pricing).scenario;
				if (!scenario) throw new Error("missing scenario");
				const financial = createIacFinancialServices({
					...deps,
					verifyLiability: () => missing !== "liability",
					pricing: {
						modelId: "terms",
						revision: "1",
						scenario,
						bindings: DEFAULT_BINDINGS,
					},
					issueLiability: () => evidence,
				});
				const plan = toFinancialPlan(inventory);
				expect(financial.assess(plan)).toMatchObject({
					quote: { ok: true },
					admissionPath: {
						kind: "bounded-budget",
						budget: "evaluation-required",
					},
				});
				expect(await financial.admit(`missing-${missing}`, plan)).toMatchObject(
					{
						status: "denied",
						code:
							missing === "settlement"
								? "budget.settlement-unavailable"
								: "LIABILITY_EVIDENCE_UNVERIFIED",
						budget: { evaluation: "unavailable", reservation: "not-created" },
					},
				);
				expect(ledger.read(IAC_NOW).reservedMicros).toBe(0);
			},
		);
	});

	it("rejects proxies, accessors, and raw model / config / request mutations without triggering traps", async () => {
		await withIacLedger({}, async (ledger, deps) => {
			let traps = 0;
			const onTrap = () => {
				traps++;
			};
			expect(() =>
				createIacFinancialServices(hostileProxy({}, onTrap) as never),
			).toThrow();
			expect(() =>
				createIacFinancialServices(
					Object.create(hostileProxy({}, onTrap)) as never,
				),
			).toThrow();
			const baseCfg = {
				authority: {},
				now: () => IAC_NOW,
				verifyLiability: () => true,
				authorize: () => undefined,
				issueLiability: () => undefined,
			};
			const defGetterTrap = <T extends object, V>(
				obj: T,
				k: string,
				val: V,
				configurable = false,
			) =>
				defProp(obj, k, {
					enumerable: true,
					configurable,
					get: () => {
						traps++;
						if (val === "throw") throw new Error("trap");
						return val;
					},
				});
			for (const key of [
				"authority",
				"now",
				"verifyLiability",
				"authorize",
				"issueLiability",
			] as const) {
				const accessor = { ...baseCfg };
				defGetterTrap(accessor, key, "throw");
				expect(() => createIacFinancialServices(accessor as never)).toThrow();
				const proxy = hostileProxy(
					key === "authority" ? {} : () => true,
					onTrap,
				);
				expect(() =>
					createIacFinancialServices({ ...baseCfg, [key]: proxy } as never),
				).toThrow();
			}
			expect(() =>
				createIacFinancialServices({ ...baseCfg, extraPolicy: true } as never),
			).toThrow();
			expect(() =>
				createIacFinancialServices({
					...baseCfg,
					[Symbol("extra")]: true,
				} as never),
			).toThrow();

			const { inventory, pricing, evidence } = makePricedFixture();
			const financial = createIacFinancialServices({ ...deps } as never);
			const plan = toFinancialPlan(inventory);
			const planAccessor = { ...plan };
			defGetterTrap(planAccessor, "targetId", "throw");
			for (const bad of [
				null,
				hostileProxy(plan, onTrap),
				planAccessor,
				{ ...plan, unknownScope: "additional account" },
				{ ...plan, complete: false },
			]) {
				expect(() => financial.assess(bad as never)).toThrow();
				expect(await financial.admit("request", bad as never)).toMatchObject({
					status: "denied",
					code: "REQUEST_INVALID",
				});
			}
			expect(
				await financial.admit(
					"request",
					plan,
					hostileProxy({}, onTrap) as never,
				),
			).toMatchObject({ status: "denied", code: "REQUEST_INVALID" });
			expect(await financial.admit("a".repeat(5000), plan)).toMatchObject({
				status: "denied",
				code: "REQUEST_INVALID",
				requestId: "",
			});

			for (const invKind of ["inventory", "resource"] as const) {
				const req = makePricedFixture();
				const target =
					invKind === "inventory" ? req.inventory : req.inventory.resources[0];
				if (!target) throw new Error("missing resource");
				defVal(target, "unrecognized", "extra");
				expectDeniedUnreserved(
					await admitIacTarget({ requestId: `inv-${invKind}`, ...req }, deps),
					"TARGET_INVENTORY_INCOMPLETE",
					ledger,
				);
			}

			const modScenario = modelState(pricing).scenario;
			if (!modScenario) throw new Error("missing scenario");
			for (const modKind of [
				"surcharge",
				"length",
				"undefined",
				"array-property",
				"sparse-array",
				"accessor",
				"prototype",
				"cycle",
				"oversized",
			] as const) {
				const s = clone(QuoteScenarioSchema, modScenario);
				const charges = s.catalog?.rateCards[0]?.charges;
				const charge = charges?.[0];
				if (!charges || !charge) throw new Error("missing charge");
				if (modKind === "surcharge") defVal(charge, "surcharge", "100");
				if (modKind === "length") defVal(charge, "length", 100);
				if (modKind === "undefined") defVal(charge, "unknown", undefined);
				if (modKind === "array-property") defVal(charges, "extra", "fee");
				if (modKind === "sparse-array") charges.length = 2;
				if (modKind === "accessor") defGetterTrap(charge, "fee", "100");
				if (modKind === "prototype")
					Object.setPrototypeOf(charge, { fee: 100 });
				if (modKind === "cycle") defVal(charge, "cycle", s);
				if (modKind === "oversized") charges.length = 1025;
				expect(() =>
					createIacFinancialServices({
						...deps,
						pricing: {
							modelId: "terms",
							revision: "1",
							scenario: s,
							bindings: DEFAULT_BINDINGS,
						},
						issueLiability: () => evidence,
					}),
				).toThrow();
			}

			for (const key of ["pricing", "destroyPricing"] as const) {
				const opts = { ...deps, issueLiability: () => evidence };
				defGetterTrap(opts, key, undefined, true);
				expect(() => createIacFinancialServices(opts)).toThrow();
			}
			expect(traps).toBe(0);
		});
	});

	it.each([
		"missing-gate",
		"missing-reasons",
		"unknown-gate",
		"non-json-event",
		"truthy-obligation",
		"unknown-proof-field",
		"accessor",
	] as const)("rejects malformed policy decision (%s) and liability micros bounds", async (kind) => {
		await withIacLedger({}, async (ledger, deps) => {
			let getters = 0;
			const result = await admitIacTarget(
				{ requestId: `pol-${kind}`, ...makePricedFixture() },
				{
					...deps,
					authorize: async (input) => {
						const p = await deps.authorize(input);
						if (kind === "missing-gate")
							defProp(p, "gate", { value: undefined });
						if (kind === "missing-reasons")
							defProp(p.gate, "reasons", { value: undefined });
						if (kind === "unknown-gate")
							defVal(p.gate, "condition", "unfulfilled");
						if (kind === "non-json-event") {
							const ev = {};
							defVal(ev, "future", undefined);
							p.gate.events.push(ev);
						}
						if (kind === "truthy-obligation")
							defProp(p.proof, "obligationsSatisfied", { value: "yes" });
						if (kind === "unknown-proof-field")
							defVal(p.proof, "unfulfilledObligation", true);
						if (kind === "accessor")
							defProp(p, "proof", {
								enumerable: true,
								get: () => {
									getters++;
									return undefined;
								},
							});
						return p;
					},
				},
			);
			expectDeniedUnreserved(result, "POLICY_UNAVAILABLE", ledger);
			expect(getters).toBe(0);
		});
	});

	it("rejects out-of-range liability numbers/bigints, non-true verifier returns, and round-trips proto evidence", async () => {
		await withIacLedger({}, async (ledger, deps) => {
			for (const badNum of [
				Number.NaN,
				Number.POSITIVE_INFINITY,
				1.5,
				-1,
				Number.MAX_SAFE_INTEGER + 1,
			]) {
				const req = makePricedFixture();
				const acct = req.evidence.providerAccounts[0];
				if (!acct) throw new Error("missing account");
				acct.liabilityMicros = badNum;
				expectDeniedUnreserved(
					await admitIacTarget({ requestId: `num-${badNum}`, ...req }, deps),
					"LIABILITY_EVIDENCE_INVALID",
					ledger,
				);
			}
			for (const badExact of [
				-1n,
				BigInt(Number.MAX_SAFE_INTEGER) + 1n,
				9_223_372_036_854_775_807n,
			]) {
				const req = makePricedFixture();
				req.evidence.maximumMicrosExact = badExact;
				expectDeniedUnreserved(
					await admitIacTarget({ requestId: `big-${badExact}`, ...req }, deps),
					"LIABILITY_EVIDENCE_INVALID",
					ledger,
				);
			}
			for (const badVerify of ["verified", 1, {}, undefined, false]) {
				expectDeniedUnreserved(
					await admitIacTarget(
						{ requestId: `ver-${String(badVerify)}`, ...makePricedFixture() },
						{
							...deps,
							verifyLiability: () =>
								// @ts-expect-error
								badVerify,
						},
					),
					"LIABILITY_EVIDENCE_UNVERIFIED",
					ledger,
				);
			}
			const ev = clone(
				IacTargetLiabilityEvidenceSchema,
				makePricedFixture().evidence,
			);
			ev.entitlementClaims = [
				create(EntitlementClaimSchema, {
					kind: "allowance",
					bucketId: "free-requests",
					unit: "request",
					units: 10,
				}),
			];
			const dec = fromBinary(
				IacTargetLiabilityEvidenceSchema,
				toBinary(IacTargetLiabilityEvidenceSchema, ev),
			);
			expect([dec.maximumMicrosExact, dec.entitlementClaims[0]?.kind]).toEqual([
				ev.maximumMicrosExact,
				"allowance",
			]);
		});
	});

	it("reserves once, revalidates receipts & service state, detects faults, and handles concurrency/fallback", async () => {
		await withIacLedger({}, async (ledger, deps) => {
			const { inventory, pricing, evidence } = makePricedFixture();
			const model = modelState(pricing);
			const scenario = model.scenario;
			if (!scenario) throw new Error("missing scenario");
			const bindings = makeBindings(model);
			const req = { requestId: "priced", inventory, pricing, evidence };
			const result = await admitIacTarget(req, deps);
			expect(result).toMatchObject({
				status: "admitted",
				budget: { evaluation: "allowed", reservation: "held" },
				reservation: { reservedMicros: 1_500_000 },
			});
			const checked = {
				reservationId: "iac:priced",
				requestId: "priced",
				targetId: "yard-a",
				tenantId: "tenant-a",
				requestDigest: result.requestDigest,
				planDigest: inventory.planDigest,
				inventoryHash: result.inventoryHash,
				modelHash: result.modelHash,
				quoteHash: result.quoteHash,
				now: IAC_NOW,
			};
			expect([
				ledger.revalidatePriced(checked),
				ledger.revalidatePriced({ ...checked, modelHash: makeSha("f") }),
				ledger.revalidatePriced({ ...checked, targetId: "other" }),
			]).toEqual([true, false, false]);
			expect(await admitIacTarget(req, deps)).toMatchObject({
				status: "replay",
				code: "EXECUTION_ALREADY_CLAIMED",
			});

			const svc = createIacFinancialServices({
				...deps,
				pricing: {
					modelId: model.modelId,
					revision: model.revision,
					scenario,
					bindings,
				},
				issueLiability: ({ priced }) =>
					Object.assign(clone(IacTargetLiabilityEvidenceSchema, evidence), {
						inventoryHash: priced.inventoryHash,
						modelHash: priced.modelHash,
						quoteHash: priced.quote.quoteHash,
					}),
			});
			const plan = toFinancialPlan(inventory);
			const svcAdmission = await svc.admit("svc-priced", plan);
			expect(svcAdmission.status).toBe("admitted");
			expect([
				await svc.revalidate(svcAdmission, plan),
				await svc.revalidate(
					{ ...svcAdmission, quoteHash: makeSha("f") },
					plan,
				),
			]).toEqual([true, false]);
			for (const badReval of [
				false,
				undefined,
				"true",
				1,
				Promise.resolve("true"),
			]) {
				const badSvc = createIacFinancialServices({
					authority: { ...ledger, revalidatePriced: () => badReval as never },
					now: () => IAC_NOW,
					pricing: {
						modelId: model.modelId,
						revision: model.revision,
						scenario,
						bindings,
					},
				});
				expect(await badSvc.revalidate(svcAdmission, plan)).toBe(false);
			}
			const state = ledger.read(IAC_NOW);
			if (!state.identity) throw new Error("identity missing");
			state.identity.policyRevision = "r2";
			ledger.configure(state, state.seq, IAC_NOW);
			expect(await svc.revalidate(svcAdmission, plan)).toBe(false);
		});

		await withIacLedger({ limit: 30_000_000 }, async (ledger, deps) => {
			for (const fault of [
				"reservation",
				"request",
				"quote",
				"bound",
				"account",
				"pin",
				"unbounded",
				"execution",
			] as const) {
				for (const phase of fault === "execution"
					? (["claim"] as const)
					: (["reserve", "claim"] as const)) {
					const wrapped = { ...ledger };
					const corrupt = (row: ReturnType<typeof ledger.reserve>) => {
						if (fault === "reservation") row.reservationId = "other";
						if (fault === "request") row.requestDigest = "other";
						if (fault === "quote") row.quoteId = "other";
						if (fault === "bound") row.reservedMicros = 0;
						if (fault === "account") row.providerAccounts = [];
						if (fault === "pin" && row.iacPricingPin)
							row.iacPricingPin.modelHash = "other";
						if (fault === "unbounded") row.unboundedExposure = true;
						if (fault === "execution") row.executionDigest = "other";
						return row;
					};
					if (phase === "reserve")
						wrapped.reserve = (i) => corrupt(ledger.reserve(i));
					else
						wrapped.claimExecution = (i) => corrupt(ledger.claimExecution(i));
					expect(
						await admitIacTarget(
							{ requestId: `rc-${phase}-${fault}`, ...makePricedFixture() },
							{ ...deps, authority: wrapped },
						),
					).toMatchObject({
						status: "uncertain",
						code:
							phase === "reserve"
								? "PRICED_RESERVATION_RECEIPT_INVALID"
								: "PRICED_EXECUTION_RECEIPT_INVALID",
					});
				}
			}
		});

		await withIacLedger({ limit: 15_000_000 }, async (ledger, deps) => {
			const asyncAuthority = {
				persistence: "durable-cas" as const,
				read: async (at: string) => ledger.read(at),
				lookup: async (id: string) => ledger.lookup(id),
				reserve: async (i: Parameters<typeof ledger.reserve>[0]) =>
					ledger.reserve(i),
				reserveUnbounded: async (
					i: Parameters<typeof ledger.reserveUnbounded>[0],
				) => ledger.reserveUnbounded(i),
				revalidateUnbounded: async (
					i: Parameters<typeof ledger.revalidateUnbounded>[0],
				) => ledger.revalidateUnbounded(i),
				revalidatePriced: async (
					i: Parameters<typeof ledger.revalidatePriced>[0],
				) => ledger.revalidatePriced(i),
				claimExecution: async (
					i: Parameters<typeof ledger.claimExecution>[0],
				) => ledger.claimExecution(i),
				settle: async (...a: Parameters<typeof ledger.settle>) =>
					ledger.settle(...a),
				uncertain: async (id: string) => ledger.uncertain(id),
				release: async (...a: Parameters<typeof ledger.release>) =>
					ledger.release(...a),
			};
			const req = { requestId: "async", ...makePricedFixture() };
			expect(
				await admitIacTarget(req, { ...deps, authority: asyncAuthority }),
			).toMatchObject({ status: "admitted" });
			expect(
				await admitIacTarget(req, { ...deps, authority: asyncAuthority }),
			).toMatchObject({ status: "replay" });

			const conc = await Promise.all([
				admitIacTarget({ requestId: "conc", ...makePricedFixture() }, deps),
				admitIacTarget({ requestId: "conc", ...makePricedFixture() }, deps),
			]);
			expect(conc.filter((d) => d.status === "admitted")).toHaveLength(1);

			expect(
				await admitIacTarget(
					{ requestId: "lost-res", ...makePricedFixture() },
					{
						...deps,
						authority: {
							...ledger,
							reserve: (i: Parameters<typeof ledger.reserve>[0]) => {
								ledger.reserve(i);
								throw new Error("lost");
							},
						},
					},
				),
			).toMatchObject({ status: "uncertain" });
			expect(
				await admitIacTarget(
					{ requestId: "reval-false", ...makePricedFixture() },
					{ ...deps, authority: { ...ledger, revalidatePriced: () => false } },
				),
			).toMatchObject({
				status: "uncertain",
				code: "PRICED_EXECUTION_UNVERIFIED",
			});
			expect(
				await admitIacTarget(
					{ requestId: "claim-race", ...makePricedFixture() },
					{
						...deps,
						authority: {
							...ledger,
							claimExecution: (
								i: Parameters<typeof ledger.claimExecution>[0],
							) => {
								ledger.claimExecution(i);
								return ledger.claimExecution(i);
							},
						},
					},
				),
			).toMatchObject({
				status: "uncertain",
				code: "EXECUTION_CLAIM_UNCERTAIN",
			});
		});

		await withIacLedger({ limit: 1_200_000 }, async (ledger, deps) => {
			const first = makePricedFixture();
			const second = makePricedFixture();
			second.inventory.targetId = "yard-b";
			const repriced = quoteTargetPricing(second.inventory, second.pricing);
			if (!repriced.ok) throw new Error(repriced.reason);
			second.evidence.targetId = "yard-b";
			second.evidence.inventoryHash = repriced.inventoryHash;
			second.evidence.maximumMicrosExact = 1_000_000n;
			const acct = second.evidence.providerAccounts[0];
			if (!acct) throw new Error("missing account");
			acct.liabilityMicros = 1_000_000;
			expect(
				await admitIacTarget({ requestId: "shared-route", ...first }, deps),
			).toMatchObject({ status: "denied", code: "provider.exhausted" });
			expect(
				await admitIacTarget({ requestId: "shared-route", ...second }, deps),
			).toMatchObject({ status: "admitted" });
			expect(
				await admitIacTarget({ requestId: "shared-route", ...first }, deps),
			).toMatchObject({
				status: "uncertain",
				code: "RESERVATION_OUTCOME_UNKNOWN",
			});
			expect(
				await admitIacTarget({ requestId: "shared-route", ...second }, deps),
			).toMatchObject({ status: "replay" });
			expect(ledger.read(IAC_NOW).reservedMicros).toBe(1_000_000);
		});
	});
});
