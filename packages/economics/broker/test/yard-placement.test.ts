import { useProviderRegions } from "../../../../scripts/test/fixtures/provider-region-scope.js";

useProviderRegions();

import { describe, expect, it } from "vitest";
import {
	BINDLE_DEPLOYMENT_REQUEST_SCHEMA,
	buildDeploymentRequestFromParts,
	contentHashOf,
	createYardInventory,
	createYardRuntimeCatalog,
	DEFAULT_YARD_GENERATION_POLICY,
	LOCAL_HOST_PROVIDER_ID,
	localYardInstance,
	matchYard,
	parseBindleDeploymentRequest,
	planYardGeneration,
	resolveBindleDeployment,
	YARD_EVENTS,
	yardEvent,
} from "../src/index.js";
import { createLocalHostCatalog } from "../src/local-host.js";
import { approveLocalHosting } from "./helpers/local-hosting.js";
import { placementYard } from "./support/placement-yard.js";

describe("yard-first placement", () => {
	it("uses the declared environment in a parsed deployment request", async () => {
		const request = parseBindleDeploymentRequest({
			schemaVersion: BINDLE_DEPLOYMENT_REQUEST_SCHEMA,
			requestId: "place-canary",
			bindleName: "shop",
			spendEstimateUsd: 0,
			yard: { selectionMode: "compatible" },
			camp: { layout: { env: "prod", envType: "canary" } },
		});
		const result = await resolveBindleDeployment(request, {
			brokerId: "broker:test",
			authorizeLocalHosting: approveLocalHosting,
			catalog: createLocalHostCatalog(),
		});
		expect(result.outcome).toBe("resolved");
		expect(result.receipt?.selectedCampId).toBe(
			`${result.receipt?.selectedYardId}/camp:canary`,
		);
	});

	it("matches an existing ready yard before generating", async () => {
		const catalog = createLocalHostCatalog();
		const yard = localYardInstance({
			yardId: "yard:local-main",
			ownerTenantId: "local",
			providerId: LOCAL_HOST_PROVIDER_ID,
		});
		const priorEvents = [
			yardEvent(YARD_EVENTS.Registered, { yard }),
			yardEvent(YARD_EVENTS.Ready, { yardId: "yard:local-main" }),
		];

		const request = buildDeploymentRequestFromParts({
			bindleName: "shop",

			yard: placementYard("yard:local-main", LOCAL_HOST_PROVIDER_ID),
			selectionMode: "compatible",
			resources: [
				{ resourceId: "api", port: "hobo:http-service", features: [] },
			],
		});

		const result = await resolveBindleDeployment(request, {
			brokerId: "broker:test",
			authorizeLocalHosting: approveLocalHosting,
			catalog,
			seedLocalYard: false,
			priorEvents,
		});

		expect(result.outcome).toBe("resolved");
		expect(result.receipt?.selectedYardId).toBe("yard:local-main");
		expect(result.receipt?.selectedProviderId).toBe(LOCAL_HOST_PROVIDER_ID);
		expect(
			result.placements.every((p) => p.providerId === LOCAL_HOST_PROVIDER_ID),
		).toBe(true);
		const units = result.receipt?.executionUnits ?? [];
		expect(units.find((u) => u.kind === "yard")?.destroyWithBindle).toBe(false);
		expect(units.find((u) => u.kind === "shared")?.destroyWithBindle).toBe(
			false,
		);
		expect(units.find((u) => u.kind === "bindle")?.destroyWithBindle).toBe(
			true,
		);
		expect(
			result.events.some((e) => e.type === YARD_EVENTS.PlacementResolved),
		).toBe(true);
	});

	it("denies generation, keeps exact mode strict, and stamps schema version", () => {
		const runtimes = createYardRuntimeCatalog();
		runtimes.register({
			schemaVersion: "hobo.yard-runtime/v1",
			runtimeId: "azure-yard/v1",
			providerId: "azure",
			version: "1",
			supportedLayout: {
				regions: ["eastus2"],
				capabilities: [],
				requireProperties: [],
			},
			resolverCatalogHash: contentHashOf("r"),
			generatorConnectorId: "conn-azure-yard",
			default: true,
			priority: 10,
			requiredPermissions: [],
			conformanceRef: "ref",
			conformanceHash: contentHashOf("c"),
			status: "approved",
		});
		const emptyLayout = {
			providerId: "azure",
			regions: [],
			require: [],
			prefer: [],
			residency: [],
			isolation: [],
			network: [],
			componentHosts: [],
			labels: {},
			properties: {},
			camps: [],
		};
		const gen = planYardGeneration({
			ownerTenantId: "t1",
			requestedLayout: emptyLayout,
			runtimeCatalog: runtimes.snapshot(),
			policy: DEFAULT_YARD_GENERATION_POLICY,
			allowGenerationRequested: true,
			attemptId: "a1",
		});
		expect(gen.allowed).toBe(false);
		expect(gen.reason).toMatch(/denies generation/i);

		const inventory = createYardInventory("broker:test");
		inventory.apply({
			type: "yard.Registered",
			yard: localYardInstance({
				yardId: "yard:other",
				ownerTenantId: "local",
				providerId: LOCAL_HOST_PROVIDER_ID,
			}),
		});
		const exact = matchYard(
			{
				requestId: "r1",
				selectionMode: "exact",
				requestedYardId: "yard:missing",
				requestedLayout: { ...emptyLayout, providerId: LOCAL_HOST_PROVIDER_ID },
				bindleManifestHash: contentHashOf("m"),
				bindleRequirementsHash: contentHashOf("req"),
				allowGenerationRequested: false,
			},
			inventory.snapshot(),
			{ ownerTenantId: "local" },
		);
		expect(exact.outcome).toBe("rejected");
		expect(exact.winnerYardId).toBeUndefined();

		const req = buildDeploymentRequestFromParts({
			yard: placementYard("local"),
			selectionMode: "compatible-or-generate",
			bindleName: "x",
			resources: [],
		});
		expect(req.schemaVersion).toBe(BINDLE_DEPLOYMENT_REQUEST_SCHEMA);
	});
});

describe("residency hard filter (ADR-0146)", () => {
	const residencyReq = (residency: readonly string[]) => ({
		requestId: "r-res",
		selectionMode: "compatible" as const,
		requestedLayout: {
			regions: [],
			require: [],
			prefer: [],
			residency: [...residency],
			isolation: [],
			network: [],
			componentHosts: [],
			labels: {},
			properties: {},
			camps: [],
		},
		bindleManifestHash: contentHashOf("m"),
		bindleRequirementsHash: contentHashOf("req"),
		allowGenerationRequested: false,
	});

	function snapshotWith(options: Parameters<typeof localYardInstance>[0]) {
		const inventory = createYardInventory("broker:test");
		inventory.apply({
			type: "yard.Registered",
			yard: localYardInstance(options),
		});
		inventory.apply({
			type: "yard.StatusChanged",
			yardId: options.yardId,
			status: "ready",
			observedAt: new Date(0).toISOString(),
		});
		return inventory.snapshot();
	}

	it("accepts matching jurisdiction or explicit residency and rejects conflicts or unknown tags", () => {
		const euSnap = snapshotWith({
			yardId: "yard:eu",
			ownerTenantId: "local",
			providerId: LOCAL_HOST_PROVIDER_ID,
			regions: ["eu-west-1"],
		});
		expect(
			matchYard(residencyReq(["eu"]), euSnap, { ownerTenantId: "local" }),
		).toMatchObject({ outcome: "existing-yard", winnerYardId: "yard:eu" });

		const usSnap = snapshotWith({
			yardId: "yard:us",
			ownerTenantId: "local",
			providerId: LOCAL_HOST_PROVIDER_ID,
			regions: ["us-east-1"],
		});
		const conflict = matchYard(residencyReq(["pii:eu"]), usSnap, {
			ownerTenantId: "local",
		});
		expect(conflict.outcome).toBe("rejected");
		expect(
			conflict.candidates[0]?.hardFailures.some((f) =>
				f.startsWith("residency-conflict:pii:eu"),
			),
		).toBe(true);

		expect(
			matchYard(
				residencyReq(["eu"]),
				snapshotWith({
					yardId: "yard:local",
					ownerTenantId: "local",
					providerId: LOCAL_HOST_PROVIDER_ID,
					residency: ["eu"],
				}),
				{ ownerTenantId: "local" },
			).outcome,
		).toBe("existing-yard");

		const invalid = matchYard(
			residencyReq(["atlantis"]),
			snapshotWith({
				yardId: "yard:any",
				ownerTenantId: "local",
				providerId: LOCAL_HOST_PROVIDER_ID,
				regions: ["eu-west-1"],
			}),
			{ ownerTenantId: "local" },
		);
		expect(invalid.outcome).toBe("rejected");
		expect(
			invalid.candidates[0]?.hardFailures.includes(
				"residency-invalid:atlantis",
			),
		).toBe(true);
	});
});
