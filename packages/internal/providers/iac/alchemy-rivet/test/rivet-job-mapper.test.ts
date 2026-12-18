import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy/bindle";
import {
	createAlchemyIacProvider,
	type FinancialPlan,
} from "@hobo/iac-alchemy/provider";
import { createRivetJobActor } from "@hobo/runtime-rivet";
import { inMemoryState, Stack } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import { setup } from "rivetkit";
import { expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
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
import { describeRivetPrimitiveSupport } from "../src/rivet.js";
import {
	bindRivetJobSource,
	createRivetJobMapper,
	type RivetJobSource,
} from "../src/rivet-job-mapper.js";
import { testStateOwnership } from "./route-fixture.js";
import {
	actorTarget,
	fixtureProviders,
	previewFinancial,
	previewProgram,
} from "./support/preview-fixture.js";

const digest = `sha256:${"a".repeat(64)}`;
function fixture() {
	const binding = createRivetJobActor({
		actorName: "job",
		semanticDigest: digest,
		maxAttempts: 4,
		maxInFlight: 2,
		authorize: () => true,
		verifyRun: () => true,
		run: () => {},
	});
	const registry = setup({
		use: { job: binding.actor },
		noWelcome: true,
	});
	const source: RivetJobSource = {
		main: "/src/job-main.ts",
		resourceName: "job",
		bindleName: "shop",
		sourceDigest: digest,
		sourceFence: {
			sourceDigest: digest,
			environmentDigest: binding.semanticDigest,
			proofRef: "host:job",
			verify: () => true,
		},
		poolDigest: `sha256:${"b".repeat(64)}`,
		isolationDigest: `sha256:${"c".repeat(64)}`,
		poolHost: {
			deployExternal: () => Effect.void,
			deployDockerfile: () => Effect.void,
			deployCrate: () => Effect.void,
		},
		registry,
		binding,
		verifySource: (claim) =>
			claim.binding === binding && claim.registry === registry,
	};
	return { binding, source };
}
it("maps the verified job actor to an Alchemy Rivet durable object", async () => {
	const { source } = fixture();
	const mapper = createRivetJobMapper(source);
	const [support] = describeRivetPrimitiveSupport(
		[{ factory: "job", allowVerbs: ["submit"] }],
		{ job: mapper },
	);
	expect(support?.reason).toContain("job completion is not reported");
	const providers = fixtureProviders("job", "https://rivet.test", "test");
	const mapped = await Effect.runPromise(
		mapBindleToAlchemy(
			bindle("shop", (b) => ({
				job: b
					.job()
					.with(sessionReplay({ enabled: false }))
					.allow("submit"),
			})),
			{ job: mapper },
			{ assessRequirements: () => ({ status: "supported" }) },
		).pipe(
			Effect.provideService(StackContext, {
				name: "Shop",
				stage: "test",
				resources: {},
				bindings: {},
				actions: {},
			}),
			Effect.provide(providers),
		),
	);
	expect(mapped.resources).toHaveLength(1);
	expect(mapped.resources[0]?.Type).toBe("Rivet.DurableObject");
	expect(mapped.primary.job).toBe(mapped.resources[0]);
});
it("rejects substituted bindings, source drift and unsupported graph dependencies", () => {
	const { binding, source } = fixture();
	expect(() =>
		bindRivetJobSource({ ...source, binding: { ...binding } }),
	).toThrow();
	expect(() =>
		bindRivetJobSource({
			...source,
			sourceFence: {
				...source.sourceFence,
				environmentDigest: `sha256:${"f".repeat(64)}`,
			},
		}),
	).toThrow();
	expect(() =>
		bindRivetJobSource({ ...source, verifySource: () => false }),
	).toThrow();
	const mapper = createRivetJobMapper(source);
	const declaration = {
		kind: "job",
		name: "job",
		stableId: "job:job",
		declaredAllow: [],
		dependsOn: [],
		annotations: [sessionReplay({ enabled: false })],
	};
	const validate = mapper.validate;
	if (!validate) throw new Error("missing mapper validation");
	expect(() =>
		validate({
			bindleName: "shop",
			declaration,
			requirements: {},
			entrypoint: undefined,
			dependencyDeclarations: {},
		}),
	).not.toThrow();
	for (const annotation of [
		sessionReplay(),
		sessionReplay({ enabled: false, sampleRate: 0.5 }),
	]) {
		expect(() =>
			validate({
				bindleName: "shop",
				declaration: { ...declaration, annotations: [annotation] },
				requirements: {},
				entrypoint: undefined,
				dependencyDeclarations: {},
			}),
		).toThrow("PRIMITIVE_UNSUPPORTED");
	}
	expect(() =>
		validate({
			bindleName: "shop",
			declaration: { ...declaration, dependsOn: ["queue"] },
			requirements: {},
			entrypoint: undefined,
			dependencyDeclarations: {},
		}),
	).toThrow("PRIMITIVE_UNSUPPORTED");
});

it("prices the exact mapped Rivet job inventory", async () => {
	const f = fixture();
	const providers = fixtureProviders("job", "https://rivet.test", "test");
	const stack = Stack(
		"Schedules",
		{ providers, state: inMemoryState() },
		mapBindleToAlchemy(
			bindle("shop", (b) => ({
				job: b
					.job()
					.with(sessionReplay({ enabled: false }))
					.allow("submit"),
			})),
			{ job: createRivetJobMapper(f.source) },
			{ assessRequirements: () => ({ status: "supported" }) },
		).pipe(Effect.map(() => ({}))),
	);
	const directory = mkdtempSync(join(tmpdir(), "hobo-rivet-job-plan-"));
	const previous = process.env.ALCHEMY_HOME;
	process.env.ALCHEMY_HOME = join(directory, "auth");
	const plans: FinancialPlan[] = [];
	try {
		const provider = createAlchemyIacProvider({
			stack,
			stateOwnership: testStateOwnership,
			runtimeLayer: Alchemist.layer(),
			runtimeDirectory: join(directory, "runtime"),
			target: actorTarget({
				targetId: "yard",
				tenantId: "tenant-a",
				stackName: "Schedules",

				programResourceId: "job",
				sourceDigest: digest,
				inventoryEvidenceRef: "inventory:1",

				resourceId: "job",

				providerAccountRef: "account-a",
			}),
			composite: {
				proofRef: f.source.sourceFence.proofRef,
				environmentDigest: f.binding.semanticDigest,
				sourceRequirements: [
					{
						resourceId: "job",
						resourceType: "Rivet.DurableObject",
						bindleName: "shop",
						applicationName: "job",
						sourceKind: "rivet-job",
						sourcePath: f.source.main,
					},
				],
				verifyEnvironment: () => true,
				verifyPlan: ({ sourceClaims }) =>
					sourceClaims.length === 1 &&
					sourceClaims[0]?.sourceKind === "rivet-job",
			},
			financial: previewFinancial(plans),
		});
		expect(
			(await provider.preview(previewProgram("Schedules", "job", "d"))).changes,
		).toBe(1);
		const plan = plans[0];
		if (!plan) throw new Error("missing financial plan");
		expect(plan.resources.map((resource) => resource.resourceId)).toEqual([
			"job",
		]);
		const base = {
			authority: {} as IacFinancialServicesOptions["authority"],
			now: () => "2026-01-02T00:00:00Z",
			verifyLiability: () => false,
			authorize: () => {
				throw new Error("unexpected authorization");
			},
			issueLiability: () => {
				throw new Error("unexpected liability");
			},
		};
		expect(createIacFinancialServices(base).assess(plan)).toMatchObject({
			quote: { ok: false, code: "PRICING_MODEL_UNAVAILABLE" },
			budget: { evaluation: "not-evaluated" },
		});
		const unpriced = {
			authorize: () => {
				throw new Error("unexpected authorization");
			},
		};
		expect(
			createIacFinancialServices({ ...base, unpriced }).assess(plan),
		).toMatchObject({
			admissionPath: {
				kind: "unpriced-policy",
				budget: "bypassed-if-authorized",
			},
		});
		const scenario = makeScenario({
			charges: [perUnitCharge("runtime", "minute", "0.25")],
			candidate: [workload("agreement-a", [usage("minute", "4", "minute")])],
		});
		const product = scenario.catalog?.products[0];
		const agreement = scenario.state?.agreements[0];
		const candidate = scenario.candidate[0];
		if (!product || !agreement || !candidate)
			throw new Error("invalid pricing fixture");
		product.id = "actor";
		product.providerId = "fixture-host";
		agreement.productId = "actor";
		candidate.productRef = "actor";
		rehashScenario(scenario);
		const pricing = { modelId: "terms", revision: "1", scenario };
		expect(
			createIacFinancialServices({
				...base,
				unpriced,
				pricing: { ...pricing, bindings: [] },
			}).assess(plan),
		).toMatchObject({
			quote: { ok: false, code: "TARGET_PRICING_INCOMPLETE" },
			admissionPath: { kind: "unavailable" },
		});
		expect(
			createIacFinancialServices({
				...base,
				pricing: {
					...pricing,
					bindings: [{ resourceId: "job", candidateIndex: 0 }],
				},
			}).assess(plan),
		).toMatchObject({
			quote: { ok: true },
			admissionPath: { kind: "bounded-budget" },
		});
	} finally {
		if (previous === undefined) delete process.env.ALCHEMY_HOME;
		else process.env.ALCHEMY_HOME = previous;
		rmSync(directory, { recursive: true, force: true });
	}
}, 30_000);
