import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	BudgetLedgerSnapshotSchema,
	buildDeploymentRequestFromParts,
	contentHashOf,
	createLocalHostCatalog,
	createSqliteBudgetAdmissionAuthority,
	HostingPolicyProofSchema,
	HostingQuoteSchema,
	LOCAL_HOST_PROVIDER_ID,
	localYardInstance,
	resolveBindleDeployment,
	YARD_EVENTS,
	yardEvent,
} from "../src/index.js";
import { placementYard } from "./support/placement-yard.js";
import { bindTestYardWork } from "./yard-hosting-fixtures.js";

async function withRaceContext(
	prefix: string,
	fn: (ctx: {
		now: () => string;
		setNow: (v: string) => void;
		authority: ReturnType<typeof createSqliteBudgetAdmissionAuthority>;
		request: ReturnType<typeof buildDeploymentRequestFromParts>;
		yard: ReturnType<typeof localYardInstance>;
		quote: ReturnType<typeof create<typeof HostingQuoteSchema>>;
		catalog: ReturnType<typeof createLocalHostCatalog>;
		makeProof: (
			input: {
				requestDigest: string;
				quote: { quoteId: string };
				quoteDigest: string;
				identity: ReturnType<
					typeof create<typeof HostingPolicyProofSchema>
				>["identity"];
			},
			effect?: "allow" | "deny",
			obligationsSatisfied?: boolean,
		) => {
			gate: { effect: "allow" | "deny"; reasons: never[]; events: never[] };
			proof: ReturnType<typeof create<typeof HostingPolicyProofSchema>>;
		};
	}) => Promise<void>,
	opts: { foreignQuote?: boolean; emptyResources?: boolean } = {},
) {
	let now = "2026-10-29T12:00:00Z";
	const dir = mkdtempSync(join(tmpdir(), prefix));
	const authority = createSqliteBudgetAdmissionAuthority({
		path: join(dir, "budget.sqlite"),
		now: () => now,
		snapshot: create(BudgetLedgerSnapshotSchema, {
			identity: {
				tenantId: "tenant",
				budgetId: "hosting",
				periodId: "2026-10",
				policyRevision: "r1",
			},
			limitMicros: 100,
			observedAt: "2026-10-29T00:00:00Z",
			validUntil: "2026-11-01T00:00:00Z",
		}),
	});
	try {
		const request = buildDeploymentRequestFromParts({
			bindleName: "shop",
			ownerTenantId: "tenant",
			yard: placementYard("local", LOCAL_HOST_PROVIDER_ID),
			selectionMode: "compatible-or-generate",
			resources: opts.emptyResources
				? []
				: [{ resourceId: "api", port: "hobo:http-service", features: [] }],
		});
		const yard = localYardInstance({
			yardId: "yard:a",
			ownerTenantId: "tenant",
			providerId: LOCAL_HOST_PROVIDER_ID,
		});
		const catalog = createLocalHostCatalog();
		const quote = create(HostingQuoteSchema, {
			quoteId: "q",
			yardId: opts.foreignQuote ? "yard:foreign" : "yard:a",
			providerId: opts.foreignQuote ? "foreign" : LOCAL_HOST_PROVIDER_ID,
			ownerTenantId: "tenant",
			currency: "USD",
			totalMicros: 10,
			liabilityBoundMicros: 20,
			components: [{ name: "execution", costMicros: 10 }],
			requestDigest: contentHashOf(request),
			observedAt: "2026-10-29T00:00:00Z",
			validUntil: "2026-11-01T00:00:00Z",
		});
		if (!opts.emptyResources) {
			bindTestYardWork(
				quote,
				request,
				"broker:test",
				catalog,
				opts.foreignQuote
					? { yardId: "yard:a", providerId: LOCAL_HOST_PROVIDER_ID }
					: undefined,
			);
		}
		const makeProof = (
			input: {
				requestDigest: string;
				quote: { quoteId: string };
				quoteDigest: string;
				identity: ReturnType<
					typeof create<typeof HostingPolicyProofSchema>
				>["identity"];
			},
			effect: "allow" | "deny" = "allow",
			obligationsSatisfied = true,
		) => ({
			gate: { effect, reasons: [], events: [] },
			proof: create(HostingPolicyProofSchema, {
				requestDigest: input.requestDigest,
				quoteId: input.quote.quoteId,
				quoteDigest: input.quoteDigest,
				identity: input.identity,
				effect,
				policyHash: "approved",
				evidenceRef: "policy",
				obligationsSatisfied,
			}),
		});
		await fn({
			now: () => now,
			setNow: (v) => {
				now = v;
			},
			authority,
			request,
			yard,
			quote,
			catalog,
			makeProof,
		});
	} finally {
		authority.close();
		rmSync(dir, { recursive: true, force: true });
	}
}

describe("funded Yard quote and policy context", () => {
	it.each([
		"provider",
		"yard",
		"liability",
		"source quote",
		"identity",
		"authority",
		"budget",
		"budget authority",
		"reserve method",
		"uncertain method",
		"persistence",
		"clock",
		"catalog",
		"owner",
		"request",
	])("refuses changed %s while policy is awaited before reserving", async (change) => {
		await withRaceContext(
			"yard-quote-race-",
			async ({ now, authority, request, yard, quote, catalog, makeProof }) => {
				const deps = {
					brokerId: "broker:test",
					ownerTenantId: "tenant",
					catalog,
					seedLocalYard: false,
					priorEvents: [
						yardEvent(YARD_EVENTS.Registered, { yard }),
						yardEvent(YARD_EVENTS.Ready, { yardId: yard.yardId }),
					],
					hostingBudget: { authority, quotes: [quote], now },
					authorizeHosting: async (
						input: Parameters<typeof makeProof>[0] & {
							quote: typeof quote;
							identity: NonNullable<
								Parameters<typeof makeProof>[0]["identity"]
							>;
							request: typeof request;
						},
					) => {
						if (change === "provider") input.quote.providerId = "foreign";
						if (change === "yard") input.quote.yardId = "yard:foreign";
						if (change === "liability") {
							input.quote.totalMicros = input.quote.liabilityBoundMicros = 1;
							input.quote.components[0].costMicros = 1;
						}
						if (change === "source quote") quote.providerId = "foreign";
						if (change === "identity") input.identity.tenantId = "foreign";
						if (change === "budget authority")
							Object.assign(deps.hostingBudget, {
								authority: { ...authority },
							});
						if (change === "reserve method") {
							const prior = authority.reserve.bind(authority);
							Object.assign(authority, {
								reserve: (i: Parameters<typeof authority.reserve>[0]) =>
									prior(i),
							});
						}
						if (change === "uncertain method") {
							const prior = authority.uncertain.bind(authority);
							Object.assign(authority, {
								uncertain: (id: string) => prior(id),
							});
						}
						if (change === "persistence")
							Object.assign(authority, { persistence: "memory" });
						if (change === "clock")
							Object.assign(deps.hostingBudget, { now: () => now() });
						if (change === "authority")
							Object.assign(deps, { authorizeHosting: () => undefined });
						if (change === "budget")
							Object.assign(deps, { hostingBudget: { ...deps.hostingBudget } });
						if (change === "catalog")
							deps.catalog.catalogHash = "sha256:changed";
						if (change === "owner")
							Object.assign(deps, { ownerTenantId: "foreign" });
						if (change === "request")
							Object.assign(input.request.yard.requestedLayout.properties, {
								changed: true,
							});
						return makeProof(input);
					},
				};
				const result = await resolveBindleDeployment(request, deps as never);
				expect(result.outcome).toBe("rejected");
				expect(result.receipt).toBeUndefined();
				expect(authority.read(now()).reservedMicros).toBe(0);
			},
		);
	});
});

describe("funded Yard hold races", () => {
	it.each([
		"catalog",
		"reserved quote",
		"expiry",
	])("retains a new hold and refuses changed %s after reservation", async (change) => {
		await withRaceContext(
			"yard-hold-race-",
			async ({
				now,
				setNow,
				authority,
				request,
				yard,
				quote,
				catalog,
				makeProof,
			}) => {
				const wrapped = {
					...authority,
					reserve(input: Parameters<typeof authority.reserve>[0]) {
						const result = authority.reserve(input);
						if (change === "catalog") catalog.catalogHash = "sha256:changed";
						if (change === "reserved quote") input.quote.providerId = "foreign";
						if (change === "expiry") setNow("2026-11-01T00:00:00Z");
						return result;
					},
				};
				const result = await resolveBindleDeployment(request, {
					brokerId: "broker:test",
					ownerTenantId: "tenant",
					catalog,
					seedLocalYard: false,
					priorEvents: [
						yardEvent(YARD_EVENTS.Registered, { yard }),
						yardEvent(YARD_EVENTS.Ready, { yardId: yard.yardId }),
					],
					hostingBudget: { authority: wrapped, quotes: [quote], now },
					authorizeHosting: (input) => makeProof(input),
				});
				expect(result.outcome).toBe("rejected");
				expect(result.receipt).toBeUndefined();
				expect(
					authority.lookup(`hosting:broker:test:${request.requestId}`)?.status,
				).toBe("held");
				setNow("2026-10-29T12:00:00Z");
				expect(authority.read(now()).reservedMicros).toBe(20);
			},
		);
	});
});

it("admits only unchanged, policy-approved funded quotes across generated cases", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.record({
				quote: fc.boolean(),
				catalog: fc.boolean(),
				budget: fc.boolean(),
				policy: fc.boolean(),
				proof: fc.boolean(),
			}),
			async (flags) => {
				await withRaceContext(
					"yard-quote-property-",
					async ({
						now,
						authority,
						request,
						yard,
						quote,
						catalog,
						makeProof,
					}) => {
						const deps = {
							brokerId: "broker:test",
							ownerTenantId: "tenant",
							catalog,
							seedLocalYard: false,
							priorEvents: [
								yardEvent(YARD_EVENTS.Registered, { yard }),
								yardEvent(YARD_EVENTS.Ready, { yardId: yard.yardId }),
							],
							hostingBudget: { authority, quotes: [quote], now },
							authorizeHosting: async (
								input: Parameters<typeof makeProof>[0] & {
									quote: typeof quote;
								},
							) => {
								if (flags.quote) input.quote.providerId = "foreign";
								if (flags.catalog) deps.catalog.catalogHash = "sha256:changed";
								if (flags.budget)
									Object.assign(deps, {
										hostingBudget: { ...deps.hostingBudget },
									});
								return makeProof(
									input,
									flags.policy ? "deny" : "allow",
									!flags.proof,
								);
							},
						};
						const result = await resolveBindleDeployment(
							request,
							deps as never,
						);
						const safe = !Object.values(flags).some(Boolean);
						expect(result.outcome).toBe(safe ? "resolved" : "rejected");
						expect(authority.read(now()).reservedMicros).toBe(safe ? 20 : 0);
					},
				);
			},
		),
		{ seed: 614525, numRuns: 100 },
	);
});

it("retains the new hold when context changes after funded admission and before the receipt", async () => {
	await withRaceContext(
		"yard-clock-race-",
		async ({ now, authority, request, yard, quote, catalog, makeProof }) => {
			const clock = () => {
				if (authority.lookup(`hosting:broker:test:${request.requestId}`))
					catalog.catalogHash = "sha256:changed";
				return now();
			};
			const result = await resolveBindleDeployment(request, {
				brokerId: "broker:test",
				ownerTenantId: "tenant",
				catalog,
				seedLocalYard: false,
				priorEvents: [
					yardEvent(YARD_EVENTS.Registered, { yard }),
					yardEvent(YARD_EVENTS.Ready, { yardId: yard.yardId }),
				],
				hostingBudget: { authority, quotes: [quote], now: clock },
				authorizeHosting: (input) => makeProof(input),
			});
			expect([result.outcome, result.receipt]).toEqual(["rejected", undefined]);
			expect(
				authority.lookup(`hosting:broker:test:${request.requestId}`)?.status,
			).toBe("held");
			expect(authority.read(now()).reservedMicros).toBe(20);
		},
	);

	await withRaceContext(
		"yard-post-admit-race-",
		async ({ now, authority, request, yard, quote, catalog, makeProof }) => {
			const result = await resolveBindleDeployment(request, {
				brokerId: "broker:test",
				ownerTenantId: "tenant",
				catalog,
				seedLocalYard: false,
				priorEvents: [
					yardEvent(YARD_EVENTS.Registered, { yard }),
					yardEvent(YARD_EVENTS.Ready, { yardId: yard.yardId }),
				],
				hostingBudget: { authority, quotes: [quote], now },
				authorizeHosting: (input) => {
					queueMicrotask(() =>
						queueMicrotask(() => {
							catalog.catalogHash = "sha256:changed";
						}),
					);
					return makeProof(input);
				},
			});
			expect([result.outcome, result.receipt]).toEqual(["rejected", undefined]);
			expect(
				authority.lookup(`hosting:broker:test:${request.requestId}`)?.status,
			).toBe("held");
			expect(authority.read(now()).reservedMicros).toBe(20);
		},
	);
});

it("rejects instead of throwing when budget lookup is unavailable", async () => {
	await withRaceContext(
		"yard-lookup-failure-",
		async ({ now, authority, request, catalog }) => {
			const broken = {
				...authority,
				lookup() {
					throw new Error("storage unavailable");
				},
			};
			const result = await resolveBindleDeployment(request, {
				brokerId: "broker:test",
				catalog,
				hostingBudget: { authority: broken, quotes: [], now },
			});
			expect([result.outcome, result.receipt]).toEqual(["rejected", undefined]);
			expect(authority.read(now()).reservedMicros).toBe(0);
		},
		{ emptyResources: true },
	);
});

it("refuses a quote for a different Yard or provider before reservation", async () => {
	await withRaceContext(
		"yard-foreign-quote-",
		async ({ now, authority, request, yard, quote, catalog, makeProof }) => {
			const result = await resolveBindleDeployment(request, {
				brokerId: "broker:test",
				ownerTenantId: "tenant",
				catalog,
				seedLocalYard: false,
				priorEvents: [
					yardEvent(YARD_EVENTS.Registered, { yard }),
					yardEvent(YARD_EVENTS.Ready, { yardId: yard.yardId }),
				],
				hostingBudget: { authority, quotes: [quote], now },
				authorizeHosting: (input) => makeProof(input),
			});
			expect([result.outcome, result.receipt]).toEqual(["rejected", undefined]);
			expect(authority.read(now()).reservedMicros).toBe(0);
		},
		{ foreignQuote: true },
	);
});
