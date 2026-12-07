import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
	createLocalHostCatalog,
	LOCAL_HOST_PROVIDER_ID,
} from "../src/local-host.js";
import { createLocalYardGenerationConnector } from "../src/yard-placement/connectors.js";
import {
	buildDeploymentRequestFromParts,
	resolveBindleDeployment,
	type YardFirstPlacementDeps,
} from "../src/yard-placement/deploy.js";
import { DEFAULT_YARD_GENERATION_POLICY } from "../src/yard-placement/generation.js";
import { createYardRuntimeCatalog } from "../src/yard-placement/inventory.js";
import { contentHashOf } from "../src/yard-placement/types.js";
import { placementYard } from "./support/placement-yard.js";

const request = () =>
	buildDeploymentRequestFromParts({
		bindleName: "shop",
		yard: placementYard("local", LOCAL_HOST_PROVIDER_ID),
		selectionMode: "compatible-or-generate",
		resources: [{ resourceId: "api", port: "hobo:http-service", features: [] }],
	});
const common = () => ({
	brokerId: "broker:test",
	catalog: createLocalHostCatalog("test"),
});
function approved(
	input: Parameters<
		NonNullable<YardFirstPlacementDeps["authorizeLocalHosting"]>
	>[0],
) {
	return {
		schemaVersion: "hobo.local-hosting-proof/v1" as const,
		bindingDigest: input.bindingDigest,
		effect: "allow" as const,
		obligationsSatisfied: true as const,
		policyHash: `sha256:${"a".repeat(64)}`,
		evidenceRef: "local-policy:test",
		liabilityBoundMicros: 0 as const,
	};
}

describe("explicit local hosting authority", () => {
	it("does not infer free hosting from a local provider name and a caller zero", async () => {
		const result = await resolveBindleDeployment(request(), common());
		expect(result.outcome).toBe("rejected");
		expect(result.receipt).toBeUndefined();
	});
	it("requires bound host policy and zero-liability attestation for the selected local work", async () => {
		const req = request();
		const authorize = vi.fn(
			(
				input: Parameters<
					NonNullable<YardFirstPlacementDeps["authorizeLocalHosting"]>
				>[0],
			) => {
				expect(input.requestDigest).toBe(contentHashOf(req));
				expect(input.providerId).toBe(LOCAL_HOST_PROVIDER_ID);
				expect(input.placements).toHaveLength(1);
				expect(input.placements[0].resourceId).toBe("api");
				expect(input.placements[0].providerId).toBe(LOCAL_HOST_PROVIDER_ID);
				expect(Object.isFrozen(input.placements)).toBe(true);
				expect(Object.isFrozen(input.placements[0])).toBe(true);
				return approved(input);
			},
		);
		const result = await resolveBindleDeployment(req, {
			...common(),
			authorizeLocalHosting: authorize,
		});
		expect(result.outcome).toBe("resolved");
		expect(authorize).toHaveBeenCalledTimes(1);
		expect(result.receipt?.localHostingProof).toMatchObject({
			bindingDigest: authorize.mock.calls[0][0].bindingDigest,
			liabilityBoundMicros: 0,
		});
	});
	it("refuses malformed, unbound, denied, non-SHA, replaced, and mid-flight mutated proofs", async () => {
		type AuthInput = Parameters<
			NonNullable<YardFirstPlacementDeps["authorizeLocalHosting"]>
		>[0];
		for (const fn of [
			(i: AuthInput) => ({ ...approved(i), schemaVersion: "unknown" }),
			(i: AuthInput) => ({ ...approved(i), effect: "deny" as const }),
			(i: AuthInput) => ({ ...approved(i), bindingDigest: "sha256:foreign" }),
			(i: AuthInput) => ({ ...approved(i), obligationsSatisfied: false }),
			(i: AuthInput) => ({ ...approved(i), policyHash: "" }),
			(i: AuthInput) => ({ ...approved(i), policyHash: "not-a-digest" }),
			(i: AuthInput) => ({ ...approved(i), evidenceRef: "" }),
			(i: AuthInput) => ({ ...approved(i), liabilityBoundMicros: 1 }),
			() => undefined,
			() => {
				throw new Error("authority unavailable");
			},
		]) {
			const res = await resolveBindleDeployment(
				request(),
				Object.assign(common(), { authorizeLocalHosting: fn }),
			);
			expect(res.outcome).toBe("rejected");
			expect(res.receipt).toBeUndefined();
		}

		for (const mutate of [
			(deps: YardFirstPlacementDeps) => {
				Object.assign(deps, {
					authorizeLocalHosting: (i: AuthInput) => approved(i),
				});
			},
			(deps: YardFirstPlacementDeps) => {
				queueMicrotask(() =>
					queueMicrotask(() =>
						Object.assign(deps, { ownerTenantId: "foreign" }),
					),
				);
			},
			(deps: YardFirstPlacementDeps) => {
				deps.catalog.catalogHash = "sha256:changed";
			},
			(deps: YardFirstPlacementDeps) => {
				Object.assign(deps, { hostingBudget: {} });
			},
			(deps: YardFirstPlacementDeps) => {
				Object.assign(deps, { brokerId: "broker:other" });
			},
			(deps: YardFirstPlacementDeps) => {
				Object.assign(deps, { ownerTenantId: "other" });
			},
			(deps: YardFirstPlacementDeps) => {
				Object.assign(deps, { catalog: { ...deps.catalog } });
			},
		]) {
			const deps: YardFirstPlacementDeps = {
				...common(),
				ownerTenantId: "local",
				authorizeLocalHosting: async (i) => {
					mutate(deps);
					return approved(i);
				},
			};
			const res = await resolveBindleDeployment(request(), deps);
			expect(res.outcome).toBe("rejected");
			expect(res.receipt).toBeUndefined();
		}
	});

	it("admits only complete bound zero-liability proofs across generated cases", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.record({
					installed: fc.boolean(),
					bound: fc.boolean(),
					allowed: fc.boolean(),
					obligations: fc.boolean(),
					policy: fc.boolean(),
					evidence: fc.boolean(),
					zero: fc.boolean(),
				}),
				async (flags) => {
					const deps = common();
					if (flags.installed)
						Object.assign(deps, {
							authorizeLocalHosting: (
								input: Parameters<
									NonNullable<YardFirstPlacementDeps["authorizeLocalHosting"]>
								>[0],
							) => ({
								...approved(input),
								bindingDigest: flags.bound
									? input.bindingDigest
									: "sha256:foreign",
								effect: flags.allowed ? "allow" : "deny",
								obligationsSatisfied: flags.obligations,
								policyHash: flags.policy ? `sha256:${"a".repeat(64)}` : "",
								evidenceRef: flags.evidence ? "evidence:test" : "",
								liabilityBoundMicros: flags.zero ? 0 : 1,
							}),
						});
					const result = await resolveBindleDeployment(request(), deps);
					const expected = Object.values(flags).every(Boolean);
					expect(result.outcome).toBe(expected ? "resolved" : "rejected");
					if (expected)
						expect(
							result.receipt?.localHostingProof?.liabilityBoundMicros,
						).toBe(0);
				},
			),
			{ seed: 614524, numRuns: 160 },
		);
	});

	it("does not use local placement approval to fund generation", async () => {
		const runtimes = createYardRuntimeCatalog();
		const connector = createLocalYardGenerationConnector();
		const provision = vi.spyOn(connector, "provision");
		runtimes.register({
			schemaVersion: "hobo.yard-runtime/v1",
			runtimeId: "local-yard/v1",
			providerId: "local",
			version: "1",
			supportedLayout: { regions: [], capabilities: [], requireProperties: [] },
			resolverCatalogHash: contentHashOf("r"),
			generatorConnectorId: connector.id,
			default: true,
			priority: 1,
			requiredPermissions: [],
			conformanceRef: "ref",
			conformanceHash: contentHashOf("c"),
			status: "approved",
		});
		const generationPolicy = {
			...DEFAULT_YARD_GENERATION_POLICY,
			id: "allow-local",
			effect: "allow-if-no-match" as const,
			allowedProviderIds: ["local"],
			allowedRuntimeIds: ["local-yard/v1"],
			allowedConnectorIds: [connector.id],
			maxConcurrentGenerations: 1,
			maxYardsPerTenant: 1,
			requireApproval: false,
			requireAttestation: false,
		};
		const req = buildDeploymentRequestFromParts({
			bindleName: "shop",
			yard: placementYard("local", "local"),
			selectionMode: "compatible-or-generate",
			allowGeneration: true,
			resources: [],
		});
		const authorize = vi.fn(approved);
		const result = await resolveBindleDeployment(req, {
			...common(),
			seedLocalYard: false,
			runtimeCatalog: runtimes,
			generationPolicy,
			connectors: new Map([[connector.id, connector]]),
			authorizeLocalHosting: authorize,
		});
		expect(result.outcome).toBe("rejected");
		expect(result.reasons?.[0]?.code).toBe("hosting-budget-admission-denied");
		expect(authorize).not.toHaveBeenCalled();
		expect(provision).not.toHaveBeenCalled();
	});
});
