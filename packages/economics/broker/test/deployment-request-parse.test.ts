import { registerProviderYard } from "@hobo/yards";
import { yard as catalog } from "@hobo/yards/catalog";
import { describe, expect, it } from "vitest";
import {
	buildDeploymentRequestFromParts,
	parseBindleDeploymentRequest,
} from "../src/index.js";
import { placementYard } from "./support/placement-yard.js";

const SCHEMA = "hobo.bindle-deployment-request/v1";

const resources = [
	{ resourceId: "api", port: "api", features: ["http"] },
] as never;

type RequestOverrides = Partial<{
	schemaVersion: string;
	requestId: string | undefined;
	bindleName: string | undefined;
	yard: object | undefined;
	resources: object | undefined;
	provider: string;
	providerId: string;
	bindleRequirements: object;
}>;

const request = (overrides: RequestOverrides = {}) => ({
	schemaVersion: SCHEMA,
	requestId: "req-1",
	bindleName: "shop",
	spendEstimateUsd: 0,
	yard: { selectionMode: "compatible" },
	resources,
	...overrides,
});

const build = (
	overrides: Partial<
		Parameters<typeof buildDeploymentRequestFromParts>[0]
	> = {},
) =>
	buildDeploymentRequestFromParts({
		yard: placementYard("local"),
		bindleName: "shop",
		resources,
		...overrides,
	} as never);

describe("parseBindleDeploymentRequest and buildDeploymentRequestFromParts", () => {
	it.each([
		"",
		" \t",
		null,
		4,
	])("refuses invalid Camp envType %j", (envType) => {
		expect(() =>
			parseBindleDeploymentRequest({
				schemaVersion: SCHEMA,
				requestId: "declared-camp",
				bindleName: "shop",
				spendEstimateUsd: 0,
				yard: {},
				camp: { layout: { envType } },
			}),
		).toThrow(/envType/);
	});

	it.each([
		[{ provider: "aws" }, /bindle-provider-selection-forbidden/u],
		[{ providerId: "aws" }, /bindle-provider-selection-forbidden/u],
		[{ provider: "" }, /bindle-provider-selection-forbidden/u],
		[{ schemaVersion: `${SCHEMA}x` }, /schemaVersion must be/u],
		[{ requestId: undefined }, /requestId required/u],
		[{ requestId: "" }, /requestId required/u],
		[{ bindleName: undefined }, /bindleName required/u],
		[{ yard: undefined }, /yard placement request required/u],
	] as const)("refuses malformed request override %#", (over, errRe) => {
		expect(() => parseBindleDeploymentRequest(request(over))).toThrow(errRe);
	});

	it("enforces provider-selection boundary, non-object refusals, defaults, and freezing", () => {
		for (const input of [null, undefined, 7, "request", true])
			expect(() => parseBindleDeploymentRequest(input)).toThrow(TypeError);
		expect(() => parseBindleDeploymentRequest([])).toThrow(
			/must be an object/u,
		);

		let errCode: string | undefined;
		try {
			parseBindleDeploymentRequest(request({ provider: "aws" }));
		} catch (err) {
			errCode = (err as { code?: string }).code;
		}
		expect(errCode).toBe("bindle-provider-selection-forbidden");
		expect(() =>
			parseBindleDeploymentRequest(request({ provider: "aws" })),
		).toThrow(/Yard placement request/u);
		expect(() =>
			parseBindleDeploymentRequest(
				request({
					yard: {
						selectionMode: "compatible",
						requestedLayout: { providerId: "aws" },
					},
				}),
			),
		).not.toThrow();

		const base = parseBindleDeploymentRequest(request());
		expect(base.yard.requestId).toContain("req-1");
		expect(base.yard.allowGenerationRequested).toBe(false);
		expect(base.bindleRequirements).toMatchObject({
			require: [],
			prefer: [],
			runtimes: [],
		});
		expect(base.resources[0]?.features).toEqual(["http"]);
		expect(base.resources[0]).not.toHaveProperty("region");
		expect(Object.isFrozen(base) && Object.isFrozen(base.yard)).toBe(true);

		expect(
			parseBindleDeploymentRequest(
				request({
					yard: {
						selectionMode: "compatible",
						requestId: "yard-9",
						allowGenerationRequested: true,
					},
				}),
			).yard,
		).toMatchObject({ requestId: "yard-9", allowGenerationRequested: true });
		expect(
			parseBindleDeploymentRequest(
				request({
					yard: {
						selectionMode: "compatible",
						allowGenerationRequested: "yes",
					},
				}),
			).yard.allowGenerationRequested,
		).toBe(false);
		expect(
			parseBindleDeploymentRequest(
				request({
					bindleRequirements: {
						require: ["managed-postgres"],
						prefer: ["eu-region"],
						runtimes: ["wasm"],
						labels: { tier: "prod" },
					},
				}),
			).bindleRequirements,
		).toMatchObject({
			require: ["managed-postgres"],
			labels: { tier: "prod" },
		});
		expect(
			parseBindleDeploymentRequest(request({ resources: undefined })).resources,
		).toEqual([]);
		expect(
			parseBindleDeploymentRequest(
				request({
					resources: [{ resourceId: "api", port: "api", region: "eu-west-1" }],
				}),
			).resources[0],
		).toMatchObject({ features: [], region: "eu-west-1" });
	});

	it("builds canonical, distinct deployment requests from imported provider yards", () => {
		const built = build();
		expect(() => parseBindleDeploymentRequest(built)).not.toThrow();
		expect(built.requestId).not.toBe(build().requestId);
		expect(built.yard.requestId).toContain(built.requestId);
		expect(built.resources[0]?.resourceId).toBe("api");
		expect(built.manifestHash).toMatch(/^sha256:/u);
		expect(build({ bindleName: "a" }).manifestHash).not.toBe(
			build({ bindleName: "b" }).manifestHash,
		);
		expect(build({ allowGeneration: true }).yard.allowGenerationRequested).toBe(
			true,
		);
		expect(built.yard.allowGenerationRequested).toBe(false);
		expect((built as { objective?: string }).objective).toBe("min-cost");
		expect(
			(build({ objective: "min-latency" }) as { objective?: string }).objective,
		).toBe("min-latency");
		expect((built as { ownerTenantId?: string }).ownerTenantId).toBe("local");
		expect(
			(build({ ownerTenantId: "acme" }) as { ownerTenantId?: string })
				.ownerTenantId,
		).toBe("acme");

		const hosts = [...built.yard.requestedLayout.componentHosts];
		expect([...hosts].sort()).toEqual(["local", "oci", "wasm"]);
		expect(hosts).toEqual([...hosts].sort());
		for (const p of ["local", "@hobo/provider-local-host"])
			expect(
				build({ yard: placementYard("local", p) }).yard.requestedLayout
					.componentHosts.length,
			).toBeGreaterThan(0);

		const cloudBuilt = build({ yard: placementYard("cloud", "aws", []) }) as {
			yard: { requestedLayout: { componentHosts: string[] } };
		};
		expect(cloudBuilt).not.toHaveProperty("provider");
		expect(cloudBuilt).not.toHaveProperty("providerId");
		expect(cloudBuilt.yard.requestedLayout.componentHosts).toEqual([]);
		expect(build({ yard: placementYard("a") }).yard).toMatchObject({
			selectionMode: "exact",
			requestedYardId: "yard:a",
		});
		expect(
			build({ yard: placementYard("a"), selectionMode: "compatible" }).yard
				.selectionMode,
		).toBe("compatible");

		const impl = placementYard();
		const yard = registerProviderYard(
			catalog("branch-office", {
				provider: "cooperative",
				regions: ["home"],
				residency: ["pii:eu"],
				network: ["private"],
				labels: { team: "checkout" },
			}),
			impl,
		);
		const projected = buildDeploymentRequestFromParts({
			bindleName: "checkout",
			yard,
			resources: [],
		});
		expect(projected.yard.requestedYardId).toBe("yard:branch-office");
		expect(projected.yard.requestedLayout).toMatchObject({
			providerId: "cooperative",
			regions: ["home"],
			residency: ["pii:eu"],
			network: ["private"],
			labels: { team: "checkout" },
		});

		for (const doc of [
			"{}",
			'{"yard":"legacy"}',
			'{"yard":{"providerId":"legacy"}}',
		]) {
			expect(() =>
				buildDeploymentRequestFromParts({
					bindleName: "shop",
					resources,
					...JSON.parse(doc),
				}),
			).toThrow(/imported provider Yard/);
		}
	});
});
