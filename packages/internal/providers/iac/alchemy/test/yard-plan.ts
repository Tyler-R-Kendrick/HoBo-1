import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AlchemyIacProviderOptions,
	alchemyTarget,
	createAlchemyIacProvider,
	type FinancialPlan,
} from "@hobo/iac-alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Provider from "alchemy/Provider";
import type { ResourceClass, ResourceLike } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { expect } from "vitest";
import {
	createIacFinancialServices,
	type IacFinancialServicesOptions,
} from "../../../../economics/broker/src/iac-financial-services.js";
import {
	makeScenario,
	perUnitCharge,
	rehashScenario,
	usage,
	workload,
} from "../../../../economics/pricing/test/fixtures.js";
import { testStateOwnership } from "./route-fixture.js";

export function stub<R extends ResourceLike>(resource: ResourceClass<R>) {
	return Provider.succeed(resource, {
		precreate: () => Effect.die(new Error("unexpected provider effect")),
		reconcile: () => Effect.die(new Error("unexpected provider effect")),
		delete: () => Effect.void,
	});
}

type PreviewOptions<Output, Requirements> = AlchemyIacProviderOptions<
	Output,
	Requirements,
	{ inventory: FinancialPlan }
>;

export async function previewMappedResources<Output, Requirements>(input: {
	stack: PreviewOptions<Output, Requirements>["stack"];
	dir: string;
	vendor: "aws" | "cloudflare";
	productId: string;
	resources: readonly (readonly [string, string])[];
	expectedChanges: number;
	sourceDigest?: string;
	composite?: PreviewOptions<Output, Requirements>["composite"];
}) {
	const {
		stack,
		dir,
		vendor,
		productId,
		resources,
		expectedChanges,
		composite,
		sourceDigest = `sha256:${"a".repeat(64)}`,
	} = input;
	const observed: FinancialPlan[] = [];
	const provider = createAlchemyIacProvider({
		stack,
		stateOwnership: testStateOwnership,
		runtimeLayer: Alchemist.layer(),
		runtimeDirectory: join(dir, "runtime"),
		target: alchemyTarget({
			targetId: "yard",
			tenantId: "tenant-a",
			stackName: "Demo",
			stage: "test",
			programResourceId: "app",
			sourceDigest,
			inventoryEvidenceRef: "inventory:1",
			resources: resources.map(([resourceId, resourceType]) => ({
				resourceId,
				resourceType,
				providerId: vendor === "aws" ? "sandbox" : vendor,
				providerAccountRef: "account-a",
				productId,
			})),
		}),
		composite: composite ?? {
			proofRef: "host:test",
			environmentDigest: `sha256:${"b".repeat(64)}`,
			sourceRequirements: [],
			verifyEnvironment: () => true,
			verifyPlan: ({ scope, effects, sourceClaims }) =>
				scope.length === expectedChanges &&
				effects.length === 0 &&
				sourceClaims.length === 0,
		},
		financial: {
			assess: (inventory) => {
				observed.push(inventory);
				return { inventory };
			},
			admit: async () => {
				throw new Error("unexpected admission");
			},
			revalidate: () => false,
			uncertain: () => {},
		},
	});
	const preview = await provider.preview({
		programId: "p",
		deploymentId: "d",
		resourceId: "app",
		provider: vendor,
		driver: "external",
		action: "apply",
		stackName: "Demo",
	});
	expect(preview.changes).toBe(expectedChanges);
	const plan = observed[0];
	if (!plan) throw new Error("financial preview missing");
	return plan;
}

function unexpected(): never {
	throw new Error("assessment attempted a budget operation");
}

function coverage(resourceId: string, status: "quoted" | "unavailable") {
	return {
		basis: "declared-inventory",
		providers: [
			{
				providerId: "cloudflare",
				status,
				resources: [
					{
						resourceId,
						binding: status === "quoted" ? "declared" : "unavailable",
					},
				],
			},
		],
	};
}

export function expectPricingCoverage(
	plan: FinancialPlan,
	candidates: readonly (readonly [string, string])[],
	cloudflareProduct?: string,
) {
	const base: IacFinancialServicesOptions = {
		authority: {
			persistence: "memory",
			read: unexpected,
			lookup: unexpected,
			claimExecution: unexpected,
			reserve: unexpected,
			reserveUnbounded: unexpected,
			revalidateUnbounded: unexpected,
			revalidatePriced: unexpected,
			settle: unexpected,
			uncertain: unexpected,
			release: unexpected,
		},
		now: () => "2026-01-02T00:00:00Z",
		verifyLiability: () => false,
		authorize: unexpected,
		issueLiability: unexpected,
	};
	const unpriced = { authorize: unexpected };
	const missing = createIacFinancialServices(base).assess(plan);
	const budget = { evaluation: "not-evaluated", reservation: "not-created" };
	expect(missing).toMatchObject({
		quote: { ok: false, code: "PRICING_MODEL_UNAVAILABLE" },
		admissionPath: { kind: "unavailable", code: "PRICING_MODEL_UNAVAILABLE" },
		budget,
	});
	expect(
		createIacFinancialServices({ ...base, unpriced }).assess(plan),
	).toMatchObject({
		admissionPath: {
			kind: "unpriced-policy",
			budget: "bypassed-if-authorized",
		},
		budget,
	});
	const scenario = makeScenario({
		charges: [perUnitCharge("runtime", "minute", "0.25")],
		candidate: candidates.map(([, minutes]) =>
			workload("agreement-a", [usage("minute", minutes, "minute")]),
		),
	});
	if (cloudflareProduct) {
		const product = scenario.catalog?.products[0];
		const agreement = scenario.state?.agreements[0];
		if (!product || !agreement || !scenario.candidate[0])
			throw new Error("pricing fixture missing");
		product.id = cloudflareProduct;
		product.providerId = "cloudflare";
		agreement.productId = cloudflareProduct;
		for (const candidate of scenario.candidate)
			candidate.productRef = cloudflareProduct;
		rehashScenario(scenario);
	}
	const bindings = candidates.map(([resourceId], candidateIndex) => ({
		resourceId,
		candidateIndex,
	}));
	const pricing = { modelId: "terms", revision: "1", scenario, bindings };
	const partials = bindings.map((_, missingIndex) =>
		bindings.filter((_, index) => index !== missingIndex),
	);
	if (bindings.length > 2) partials.push(bindings.slice(0, 1));
	for (const subset of partials) {
		const incomplete = createIacFinancialServices({
			...base,
			unpriced,
			pricing: {
				...pricing,
				bindings: subset,
			},
		}).assess(plan);
		expect(incomplete.quote).toMatchObject({
			ok: false,
			code: "TARGET_PRICING_INCOMPLETE",
		});
		expect(incomplete.admissionPath).toEqual({
			kind: "unavailable",
			code: "TARGET_PRICING_INCOMPLETE",
		});
		expect(incomplete.budget).toMatchObject(budget);
	}
	const priced = createIacFinancialServices({ ...base, pricing }).assess(plan);
	if (!priced.quote.ok) throw new Error(JSON.stringify(priced.quote));
	expect(priced).toMatchObject({
		quote: { ok: true },
		admissionPath: { kind: "bounded-budget", budget: "evaluation-required" },
		budget,
	});
	if (cloudflareProduct && candidates.length === 1 && candidates[0]) {
		const [resourceId] = candidates[0];
		expect(missing.providerCoverage).toMatchObject(
			coverage(resourceId, "unavailable"),
		);
		expect(priced.providerCoverage).toMatchObject(
			coverage(resourceId, "quoted"),
		);
	}
}

export async function withPlanDirectory(
	prefix: string,
	run: (directory: string) => Promise<void>,
) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	const prior = process.env.ALCHEMY_HOME;
	process.env.ALCHEMY_HOME = join(dir, "auth");
	try {
		await run(dir);
	} finally {
		if (prior === undefined) delete process.env.ALCHEMY_HOME;
		else process.env.ALCHEMY_HOME = prior;
		rmSync(dir, { recursive: true, force: true });
	}
}
