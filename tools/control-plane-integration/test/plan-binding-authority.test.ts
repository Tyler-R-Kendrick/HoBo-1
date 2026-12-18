import { type HoboManifest, parseManifest } from "@hobo/bindles";
import { createCloudflareProvider } from "@hobo/cloud-cloudflare";
import {
	canonicalPlanJson,
	createRegistryFromProviders,
	type PlanBindingAuthority,
	parseProfileDefinition,
	plan,
	RESOURCE_DEFINITION_SCHEMA,
	type ResourceDefinition,
	type ResourceDefinitionSemantics,
	type YardBindingContext,
} from "@hobo/control-plane";
import type { JsonObject } from "@hobo/core/json";
import {
	createCapabilityProfileRegistry,
	parseCapabilityRequirement,
	STANDARD_CAPABILITY_PROFILES,
	type TrustPolicy,
} from "@hobo/manifest-profiles";
import { describe, expect, it } from "vitest";

const NOW = Date.UTC(2026, 7, 8);

const profiles = createCapabilityProfileRegistry(STANDARD_CAPABILITY_PROFILES);

const policy: TrustPolicy = {
	minimumProviderClass: "experimental",
	maximumClaimActions: 4,
	creatorAuthorityAfterClaim: "may-be-retained",
	allowPack: true,
	allowBridge: true,
	allowSponsor: true,
	requireExportProfile: false,
	requireSecretCustody: true,
	maximumEvidenceAgeMs: 30 * 24 * 60 * 60 * 1000,
	maximumSponsorExposureMinorUnits: 10_000,
};

function semantics(
	overrides: Partial<ResourceDefinitionSemantics> & {
		productId: string;
		implementsProfiles: ResourceDefinitionSemantics["implementsProfiles"];
	},
): ResourceDefinitionSemantics {
	return {
		schemaVersion: RESOURCE_DEFINITION_SCHEMA,
		displayName: overrides.productId,
		runtimeModels: ["paas"],
		structuredCapabilities: {},
		placementConstraints: [],
		producesBindingProfiles: ["binding.http/v1"],
		migrationProfiles: [],
		bootstrapStrategyRef: "bootstrap.anonymous-claimable/v1",
		claimStrategyRef: "claim.resource/v1",
		compilerRef: "compile.test/v1",
		executorRef: "execute.test/v1",
		permissionProfileRef: "permissions.test/v1",
		trustEvidenceRef: "evidence.test/v1",
		sourceEvidenceRefs: [],
		remediation: [],
		providerClass: "established",
		evidenceExpiresAtMs: NOW + 86_400_000,
		evidenceSignatureValid: true,
		creatorAuthorityAfterClaim: "rotatable",
		claimAtomicity: "single-resource",
		claimActionCount: 1,
		continuity: {
			endpoint: "preserved",
			data: "preserved",
			credentials: "rotated",
		},
		supportsExport: true,
		supportsRotation: true,
		supportsRevocation: true,
		sponsorExposureMinorUnits: 0,
		secretCustodyAvailable: true,
		...overrides,
	};
}

function definition(
	id: string,
	providerId: string,
	productId: string,
	profileId: string,
	port = "kv",
): ResourceDefinition {
	return parseProfileDefinition({
		id,
		providerId,
		port,
		features: [],
		regions: [],
		specificity: 1,
		priority: 1,
		cost: { sku: id, unit: "hour", marginalPrice: "0" },
		satisfies: (req) =>
			req.port === port ? { kind: "full" } : { kind: "none" },
		semantics: semantics({
			productId,
			implementsProfiles: [
				{
					profileId,
					versionRange: ">=1",
					realization: "native",
					conformanceRef: "conformance.kv/v1",
					conformance: "pass",
				},
			],
		}),
	});
}

// Two Cloudflare offerings for the same capability — the normal case for a
// catalog, and precisely what makes the Yard's row the deciding constraint.
const kvDefinition = definition(
	"cloudflare.kv/v1",
	"cloudflare",
	"cloudflare.kv/v1",
	"kv.key-value/v1",
);
const durableDefinition = definition(
	"cloudflare.durable-kv/v1",
	"cloudflare",
	"cloudflare.durable-kv/v1",
	"kv.key-value/v1",
);

const kvRequirement = parseCapabilityRequirement({
	requiredProfiles: [{ profileId: "kv.key-value/v1", versionRange: ">=1" }],
});

function helloBindle(): HoboManifest {
	return parseManifest({
		schema: "hobo.manifest/v1",
		componentHost: { kind: "wasmtime", version: "1.0.0" },
		resources: {
			sessions: { type: "data.v1", port: "kv" },
		},
	});
}

function registry() {
	const base = createRegistryFromProviders([createCloudflareProvider()]);
	return {
		...base,
		definitions: () => [
			kvDefinition,
			durableDefinition,
			...base
				.definitions()
				.filter((entry) => entry.port === "objectStore")
				.map((entry) => ({ ...entry, providerId: "cloudflare" })),
		],
	};
}

function authority(
	yard: YardBindingContext,
	overrides: Partial<PlanBindingAuthority> = {},
): PlanBindingAuthority {
	return {
		yard,
		profiles,
		definitions: [kvDefinition, durableDefinition],
		policy,
		nowMs: NOW,
		requirements: { sessions: kvRequirement },
		...overrides,
	};
}

const kvYard = (
	productId: string,
	properties?: JsonObject,
): YardBindingContext => ({
	yardId: "yard:edge",
	providerId: "cloudflare",
	bindings: [
		{
			contract: "hobo.yard-binding/v1",
			profile: "kv.key-value/v1",
			productId,
			...(properties !== undefined ? { properties } : undefined),
		},
	],
});

describe("plan() with Yard binding authority", () => {
	it("only takes a schedule's target from its single dependency", () => {
		const schedule = definition(
			"cloudflare.schedule/v1",
			"cloudflare",
			"cloudflare.schedule/v1",
			"service.scheduled/v1",
			"schedule",
		);
		for (const [bind, target] of [
			[[], undefined],
			[["left", "right"], undefined],
			[["left"], "left"],
		] as const) {
			const manifest = parseManifest({
				schema: "hobo.manifest/v1",
				componentHost: { kind: "wasmtime", version: "1.0.0" },
				resources: {
					left: { type: "data.v1", port: "schedule" },
					right: { type: "data.v1", port: "schedule" },
					tick: {
						type: "data.v1",
						port: "schedule",
						bind,
						annotations: { cadence: "*/5 * * * *" },
					},
				},
			});
			const result = plan(
				manifest,
				{
					deploymentId: "schedule-target",
					binding: authority(
						{
							yardId: "yard:edge",
							providerId: "cloudflare",
							bindings: [
								{
									profile: "service.scheduled/v1",
									productId: schedule.id,
									properties: {
										target: "someone-elses-worker",
										cron: "0 0 * * *",
									},
								},
							],
						},
						{
							definitions: [schedule],
							requirements: {
								tick: parseCapabilityRequirement({
									requiredProfiles: [
										{ profileId: "service.scheduled/v1", versionRange: ">=1" },
									],
								}),
							},
						},
					),
				},
				{ ...registry(), definitions: () => [schedule] },
			);
			expect(result.ok, JSON.stringify(result)).toBe(true);
			if (!result.ok) return;
			const parameters = result.plan.resources.find(
				(resource) => resource.name === "tick",
			)?.realizationParameters;
			if (target === undefined)
				expect(parameters).toEqual({ cron: "*/5 * * * *" });
			else expect(parameters).toEqual({ cron: "*/5 * * * *", target });
		}
	});

	it("lands the selected product on both the decision and the plan node", () => {
		const result = plan(
			helloBindle(),
			{
				deploymentId: "d-1",
				binding: authority(kvYard("cloudflare.kv/v1")),
			},
			registry(),
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;

		const node = result.plan.resources.find((r) => r.name === "sessions");
		expect(node?.productId).toBe("cloudflare.kv/v1");
		const decision = result.decisions.find((d) => d.resource === "sessions");
		expect(decision?.productId).toBe("cloudflare.kv/v1");
	});

	it("carries the Yard's realization parameters onto the plan node", () => {
		const result = plan(
			helloBindle(),
			{
				deploymentId: "d-2",
				binding: authority(
					kvYard("cloudflare.kv/v1", { ttlSeconds: 3600, tier: "standard" }),
				),
			},
			registry(),
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;

		const node = result.plan.resources.find((r) => r.name === "sessions");
		expect(node?.realizationParameters).toEqual({
			ttlSeconds: 3600,
			tier: "standard",
		});
		// Provider-native parameters are a non-portable surface, and the scorer
		// needs to name *which* row cost the portability, not merely that
		// something did.
		expect(node?.nonPortableRows?.length).toBeGreaterThan(0);
	});

	it("the row is the deciding constraint: a different row selects a different product", () => {
		const first = plan(
			helloBindle(),
			{ deploymentId: "d-3", binding: authority(kvYard("cloudflare.kv/v1")) },
			registry(),
		);
		const second = plan(
			helloBindle(),
			{
				deploymentId: "d-3",
				binding: authority(kvYard("cloudflare.durable-kv/v1")),
			},
			registry(),
		);
		expect(first.ok && second.ok).toBe(true);
		if (!first.ok || !second.ok) return;
		expect(first.plan.resources[0]?.productId).toBe("cloudflare.kv/v1");
		expect(second.plan.resources[0]?.productId).toBe(
			"cloudflare.durable-kv/v1",
		);
	});

	it("fails closed when the Yard's rows admit nothing, rather than falling back", () => {
		// A row naming a product no definition publishes must refuse. Falling
		// through to the port-only winner would deploy an offering the Yard never
		// declared — the Yard's authority would be advisory, not binding.
		const result = plan(
			helloBindle(),
			{
				deploymentId: "d-4",
				binding: authority(kvYard("cloudflare.not-registered/v1")),
			},
			registry(),
		);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.remediations.length).toBeGreaterThan(0);
		expect(JSON.stringify(result.remediations)).toContain(
			"cloudflare.not-registered/v1",
		);
	});

	it("rejects an unused row whose product belongs to another provider", () => {
		const foreign = definition(
			"neon.db/v1",
			"neon",
			"neon.db/v1",
			"data.postgres/v1",
		);
		const yard = kvYard("cloudflare.kv/v1");
		const result = plan(
			helloBindle(),
			{
				deploymentId: "unused-foreign",
				binding: authority(
					{
						...yard,
						bindings: [
							...yard.bindings,
							{ profile: "data.postgres/v1", productId: "neon.db/v1" },
						],
					},
					{ definitions: [kvDefinition, foreign] },
				),
			},
			registry(),
		);
		expect(result.ok).toBe(false);
		if (!result.ok)
			expect(result.remediations).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ code: "YARD_BINDING_PROVIDER_MISMATCH" }),
				]),
			);
	});

	it("never matches an unprofiled resource to a foreign provider", () => {
		const base = registry();
		const foreignOnly = {
			...base,
			definitions: () =>
				base.definitions().map((entry) => ({ ...entry, providerId: "neon" })),
		};
		const result = plan(
			helloBindle(),
			{
				deploymentId: "foreign-legacy",
				binding: authority(kvYard("cloudflare.kv/v1"), { requirements: {} }),
			},
			foreignOnly,
		);
		expect(result.ok).toBe(false);
	});

	it("is deterministic: two passes over the same authority are byte-identical", () => {
		const config = {
			deploymentId: "d-5",
			binding: authority(kvYard("cloudflare.kv/v1", { ttlSeconds: 60 })),
		};
		const a = plan(helloBindle(), config, registry());
		const b = plan(helloBindle(), config, registry());
		expect(a.ok && b.ok).toBe(true);
		if (!a.ok || !b.ok) return;
		expect(canonicalPlanJson(a.plan)).toBe(canonicalPlanJson(b.plan));
	});
});

describe("plan() without binding authority", () => {
	it("leaves product and realization parameters absent for a port-only entry", () => {
		const result = plan(helloBindle(), { deploymentId: "d-6" }, registry());
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		const node = result.plan.resources[0];
		// Absent means "not decided here", never "any product will do". A driver
		// reading this plan must fail closed rather than guess a product.
		expect(node?.productId).toBeUndefined();
		expect(node?.realizationParameters).toBeUndefined();
	});

	it("uses manifest placement for a resource outside the Yard requirements", () => {
		// The authority covers `sessions` only; a manifest resource outside
		// `requirements` must not be refused for lacking an entry.
		const manifest = parseManifest({
			schema: "hobo.manifest/v1",
			componentHost: { kind: "wasmtime", version: "1.0.0" },
			resources: {
				sessions: { type: "data.v1", port: "kv" },
				assets: { type: "data.v1", port: "objectStore" },
			},
		});
		const result = plan(
			manifest,
			{ deploymentId: "d-7", binding: authority(kvYard("cloudflare.kv/v1")) },
			registry(),
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		const assets = result.plan.resources.find((r) => r.name === "assets");
		expect(assets).toBeDefined();
		expect(assets?.productId).toBeUndefined();
	});
});
