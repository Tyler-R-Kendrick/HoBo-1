import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { create, fromBinary, toBinary, toJsonString } from "@bufbuild/protobuf";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { YardPlacementReceiptSchema } from "../src/_generated/yard_placement_pb.js";
import { LOCAL_HOST_PROVIDER_ID } from "../src/local-host.js";
import type { BrokerCatalogDefinition } from "../src/types.js";
import {
	buildDeploymentRequestFromParts,
	prepareYardHostingWork,
	prepareYardHostingWorkCandidates,
	resolveBindleDeployment,
} from "../src/yard-placement/deploy.js";
import { approveLocalHosting } from "./helpers/local-hosting.js";
import { placementYard } from "./support/placement-yard.js";

const definition = (id: string, price = "0"): BrokerCatalogDefinition => ({
	id,
	providerId: LOCAL_HOST_PROVIDER_ID,
	port: "service",
	features: [],
	regions: ["local"],
	cost: { sku: id, unit: "hour", marginalPrice: price },
	satisfies: () => ({ kind: "full" }),
});
async function resolve(
	definitions: BrokerCatalogDefinition[],
	region?: string,
) {
	const resource = {
		resourceId: "api",
		port: "service",
		features: ["required"],
	};
	const resources = region ? [{ ...resource, region }] : [resource];
	const request = buildDeploymentRequestFromParts({
		bindleName: "shop",
		yard: placementYard("local", LOCAL_HOST_PROVIDER_ID),
		selectionMode: "compatible-or-generate",
		resources,
	});
	return resolveBindleDeployment(request, {
		brokerId: "broker:test",
		authorizeLocalHosting: approveLocalHosting,
		catalog: { catalogHash: "sha256:catalog", definitions: () => definitions },
	});
}

describe("Yard residual placement evidence", () => {
	it.each(["", "unknown", " UNKNOWN "])(
		"canonicalizes unpriced unit %j for independent Yard work",
		(unit) => {
			const item = definition("candidate", "1");
			item.cost = {
				sku: "",
				unit,
				marginalPrice: "1",
				pricingStatus: "estimate",
			};
			const request = buildDeploymentRequestFromParts({
				bindleName: "shop",
				ownerTenantId: "tenant",
				yard: placementYard("local", LOCAL_HOST_PROVIDER_ID),
				selectionMode: "compatible-or-generate",
				resources: [{ resourceId: "api", port: "service", features: [] }],
			});
			const plan = prepareYardHostingWork({
				request,
				brokerId: "broker:test",
				ownerTenantId: "tenant",
				yardId: "yard:a",
				providerId: LOCAL_HOST_PROVIDER_ID,
				catalog: { catalogHash: "sha256:catalog", definitions: () => [item] },
			});
			if ("error" in plan) throw new Error(plan.error);
			expect(plan.placements[0]).toMatchObject({
				unit: "unknown",
				pricingStatus: "unknown",
				marginalPrice: "",
			});
		},
	);
	it("serializes a local proof and states that no shared budget was evaluated", async () => {
		const result = await resolve([definition("local", "1")]);
		expect(result.outcome).toBe("resolved");
		if (!result.receipt) throw new Error("receipt missing");
		const wire = fromBinary(
			YardPlacementReceiptSchema,
			toBinary(
				YardPlacementReceiptSchema,
				create(YardPlacementReceiptSchema, result.receipt),
			),
		);
		expect(wire.budgetEvaluation).toBe("not-evaluated");
		expect(wire.fundingSource).toBe("local-proof");
		expect(wire.localHostingProof).toMatchObject({
			schemaVersion: "hobo.local-hosting-proof/v1",
			effect: "allow",
			obligationsSatisfied: true,
			liabilityBoundMicros: 0,
		});
		expect(wire.localHostingProof?.bindingDigest).toBe(
			result.receipt.localHostingProof?.bindingDigest,
		);
		expect(wire.budgetReservation).toBeUndefined();
		const directory = mkdtempSync(join(tmpdir(), "yard-local-receipt-"));
		try {
			const file = join(directory, "receipt.json");
			writeFileSync(
				file,
				toJsonString(YardPlacementReceiptSchema, wire, {
					useProtoFieldName: true,
					alwaysEmitImplicit: true,
				}),
			);
			const schema = fileURLToPath(
				new URL("../data-models/yard_placement.cue", import.meta.url),
			);
			const cue = process.env.HOBO_CUE_BIN ?? "cue";
			const checked = spawnSync(
				cue,
				["vet", "-c", "-d", "#YardPlacementReceipt", schema, file],
				{ encoding: "utf8", timeout: 15000 },
			);
			expect(checked.status, checked.stderr || checked.error?.message).toBe(0);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("rejects an explicitly unknown price even with a numeric placeholder", async () => {
		const unknown = definition("unknown", "0");
		unknown.cost = { ...unknown.cost, pricingStatus: "unknown" };
		const result = await resolve([unknown, definition("paid", "1")]);
		expect(result.outcome).toBe("rejected");
	});

	it("refuses an unpriced local placement without independent hosting budget evidence", async () => {
		const unknown = definition("unknown", "0");
		unknown.cost.pricingStatus = "unknown";
		const result = await resolve([unknown]);
		expect(result.outcome).toBe("rejected");
		expect(result.placements).toEqual([]);
	});

	it("does not choose among multiple unpriced Yard definitions by catalog order", () => {
		const first = definition("first", "0");
		first.cost.pricingStatus = "unknown";
		const second = definition("second", "1");
		const request = buildDeploymentRequestFromParts({
			bindleName: "shop",
			ownerTenantId: "tenant",
			yard: placementYard("local", LOCAL_HOST_PROVIDER_ID),
			selectionMode: "compatible-or-generate",
			resources: [{ resourceId: "api", port: "service", features: [] }],
		});
		for (const definitions of [
			[first, second],
			[second, first],
		]) {
			const plan = prepareYardHostingWork({
				request,
				brokerId: "broker:test",
				ownerTenantId: "tenant",
				yardId: "yard:a",
				providerId: LOCAL_HOST_PROVIDER_ID,
				catalog: {
					catalogHash: "sha256:catalog",
					definitions: () => definitions,
				},
			});
			expect(plan).toMatchObject({ code: "catalog-price-unavailable" });
		}
	});

	it("prepares every candidate for independent whole-work quotes in stable order", () => {
		const first = definition("first", "0");
		first.cost.pricingStatus = "unknown";
		const second = definition("second", "1");
		const request = buildDeploymentRequestFromParts({
			bindleName: "shop",
			ownerTenantId: "tenant",
			yard: placementYard("local", LOCAL_HOST_PROVIDER_ID),
			selectionMode: "compatible-or-generate",
			resources: [{ resourceId: "api", port: "service", features: [] }],
		});
		const all = [first, second];
		let expected: readonly string[] | undefined;
		for (const definitions of [all, [...all].reverse()]) {
			const result = prepareYardHostingWorkCandidates({
				request,
				brokerId: "broker:test",
				ownerTenantId: "tenant",
				yardId: "yard:a",
				providerId: LOCAL_HOST_PROVIDER_ID,
				catalog: {
					catalogHash: "sha256:catalog",
					definitions: () => definitions,
				},
			});
			if ("error" in result) throw new Error(result.error);
			expect(
				result.candidates.map(
					(candidate) => candidate.placements[0]?.definitionId,
				),
			).toEqual(["first", "second"]);
			expect(result.candidates[0]?.placements[0]).toMatchObject({
				pricingStatus: "unknown",
				marginalPrice: "",
			});
			const hashes = result.candidates.map((candidate) => candidate.workDigest);
			expect(new Set(hashes).size).toBe(2);
			if (expected) expect(hashes).toEqual(expected);
			expected = hashes;
		}
	});

	it("restricts prepared quote work to the Yard's declared regions", () => {
		const request = buildDeploymentRequestFromParts({
			bindleName: "shop",
			ownerTenantId: "tenant",
			yard: placementYard("local", LOCAL_HOST_PROVIDER_ID),
			selectionMode: "compatible-or-generate",
			resources: [{ resourceId: "api", port: "service", features: [] }],
		});
		const candidate = {
			...definition("choice", "1"),
			regions: ["external", "local"],
		};
		const input = {
			request,
			brokerId: "broker:test",
			ownerTenantId: "tenant",
			yardId: "yard:a",
			providerId: LOCAL_HOST_PROVIDER_ID,
			catalog: {
				catalogHash: "sha256:catalog",
				definitions: () => [candidate],
			},
		};
		const restricted = prepareYardHostingWorkCandidates({
			...input,
			yardRegions: ["local"],
		});
		if ("error" in restricted) throw new Error(restricted.error);
		expect(
			restricted.candidates.map((item) => item.placements[0]?.region),
		).toEqual(["local"]);
		expect(
			prepareYardHostingWorkCandidates({
				...input,
				yardRegions: ["elsewhere"],
			}),
		).toMatchObject({ code: "no-definition-in-yard-provider" });
		expect(
			prepareYardHostingWorkCandidates({ ...input, yardRegions: [""] }),
		).toMatchObject({ code: "yard-regions-invalid" });
		expect(
			prepareYardHostingWorkCandidates({
				...input,
				yardRegions: Array.from({ length: 129 }, (_, index) => `r${index}`),
			}),
		).toMatchObject({ code: "yard-regions-invalid" });
	});

	it("bounds candidate and region combinations before preparing quote work", () => {
		const request = buildDeploymentRequestFromParts({
			bindleName: "shop",
			ownerTenantId: "tenant",
			yard: placementYard("local", LOCAL_HOST_PROVIDER_ID),
			selectionMode: "compatible-or-generate",
			resources: [{ resourceId: "api", port: "service", features: [] }],
		});
		const candidate = definition("many", "1");
		const scenarios = [
			Array.from({ length: 129 }, (_, index) => definition(`id-${index}`, "1")),
			[
				{
					...candidate,
					regions: Array.from({ length: 129 }, (_, index) => `region-${index}`),
				},
			],
		];
		const atLimit = scenarios[0]?.slice(0, 128);
		if (!atLimit) throw new Error("test candidates missing");
		const bounded = prepareYardHostingWorkCandidates({
			request,
			brokerId: "broker:test",
			ownerTenantId: "tenant",
			yardId: "yard:a",
			providerId: LOCAL_HOST_PROVIDER_ID,
			catalog: { catalogHash: "sha256:catalog", definitions: () => atLimit },
		});
		if ("error" in bounded) throw new Error(bounded.error);
		expect(bounded.candidates).toHaveLength(128);
		for (const definitions of scenarios) {
			const result = prepareYardHostingWorkCandidates({
				request,
				brokerId: "broker:test",
				ownerTenantId: "tenant",
				yardId: "yard:a",
				providerId: LOCAL_HOST_PROVIDER_ID,
				catalog: {
					catalogHash: "sha256:catalog",
					definitions: () => definitions,
				},
			});
			expect(result).toMatchObject({ code: "quote-search-limit" });
		}
	});

	it("enumerates the Cartesian product of resource and region choices", () => {
		const request = buildDeploymentRequestFromParts({
			bindleName: "shop",
			ownerTenantId: "tenant",
			yard: placementYard("local", LOCAL_HOST_PROVIDER_ID),
			selectionMode: "compatible-or-generate",
			resources: [
				{ resourceId: "api", port: "service", features: [] },
				{ resourceId: "jobs", port: "queue", features: [] },
			],
		});
		const api = { ...definition("api", "1"), regions: ["west", "east"] };
		const queue = {
			...definition("queue", "1"),
			port: "queue",
			satisfies: (req: { port: string }) => ({
				kind: req.port === "queue" ? "full" : "none",
			}),
		};
		api.satisfies = (req) => ({
			kind: req.port === "service" ? "full" : "none",
		});
		const result = prepareYardHostingWorkCandidates({
			request,
			brokerId: "broker:test",
			ownerTenantId: "tenant",
			yardId: "yard:a",
			providerId: LOCAL_HOST_PROVIDER_ID,
			catalog: {
				catalogHash: "sha256:catalog",
				definitions: () => [api, queue],
			},
		});
		if ("error" in result) throw new Error(result.error);
		expect(
			result.candidates.map((candidate) => candidate.placements[0]?.region),
		).toEqual(["east", "west"]);
		expect(
			new Set(result.candidates.map((candidate) => candidate.workDigest)).size,
		).toBe(2);
	});

	it("rejects pricing status changed during capability evaluation", async () => {
		const changed = definition("changed", "1");
		changed.cost = { ...changed.cost, pricingStatus: "estimate" };
		changed.satisfies = () => {
			changed.cost.pricingStatus = "unknown";
			return { kind: "full" };
		};
		expect((await resolve([changed])).outcome).toBe("rejected");
	});

	it("requires an explicit verified-zero status for a zero yard price", async () => {
		const zero = definition("zero", "0");
		expect((await resolve([zero])).outcome).toBe("rejected");
		zero.cost.pricingStatus = "verified-zero";
		expect((await resolve([zero])).outcome).toBe("resolved");
		zero.cost.marginalPrice = "1";
		expect((await resolve([zero])).outcome).toBe("rejected");
	});

	it("rejects a yard price whose unit is unknown", async () => {
		const candidate = definition("unknown-unit", "1");
		candidate.cost.unit = "unknown";
		expect((await resolve([candidate])).outcome).toBe("rejected");
	});

	it("rejects a yard price above the bounded decimal limit", async () => {
		expect(
			(await resolve([definition("too-long", `0.${"1".repeat(127)}`)])).outcome,
		).toBe("rejected");
	});

	it("rejects an unrecognized yard pricing status", async () => {
		const candidate = definition("invalid-status", "1");
		Object.assign(candidate.cost, { pricingStatus: "unexpected" });
		expect((await resolve([candidate])).outcome).toBe("rejected");
	});
	it("rejects a partial capability verdict", async () => {
		const result = await resolve([
			{
				...definition("partial"),
				satisfies: () => ({ kind: "partial", missing: ["required"] }),
			},
		]);
		expect(result.outcome).toBe("rejected");
	});
	it("does not force a wildcard whose capability verdict is none", async () => {
		const result = await resolve([
			{
				...definition("wildcard"),
				port: "*",
				satisfies: () => ({ kind: "none" }),
			},
		]);
		expect(result.outcome).toBe("rejected");
	});
	it("rejects a region unsupported by the chosen definition", async () => {
		const result = await resolve([definition("local")], "another-region");
		expect(result.outcome).toBe("rejected");
	});
	it("rejects malformed region metadata instead of treating characters as regions", async () => {
		const malformed = definition("malformed");
		Object.assign(malformed, { regions: "local" });
		expect((await resolve([malformed])).outcome).toBe("rejected");
	});
	it("rejects a definition changed by its capability callback", async () => {
		const changed = definition("changed");
		changed.satisfies = () => {
			changed.cost.marginalPrice = "9";
			return { kind: "full" };
		};
		expect((await resolve([changed])).outcome).toBe("rejected");
	});
	it("turns a failing capability callback into a rejection", async () => {
		const result = await resolve([
			{
				...definition("throw"),
				satisfies: () => {
					throw new Error("broken catalog");
				},
			},
		]);
		expect(result.outcome).toBe("rejected");
	});
	it("compares marginal decimals without losing precision", async () => {
		const result = await resolve([
			definition("a", "0.10000000000000001"),
			definition("z", "0.10000000000000000"),
		]);
		expect(result.placements[0]?.definitionId).toBe("z");
	});
	it("rejects malformed, negative and incomparable candidate prices", async () => {
		for (const price of ["bad", "-1", "1e2"]) {
			expect(
				(await resolve([definition("bad", price), definition("good", "1")]))
					.outcome,
			).toBe("rejected");
		}
		expect(
			(
				await resolve([
					definition("a", "1"),
					{
						...definition("b", "1"),
						cost: { sku: "b", unit: "request", marginalPrice: "1" },
					},
				])
			).outcome,
		).toBe("rejected");
	});
	it("rejects conflicting definition identities", async () => {
		expect(
			(await resolve([definition("same", "0"), definition("same", "1")]))
				.outcome,
		).toBe("rejected");
	});
	it("rejects a definition that changes provider during capability checks", async () => {
		const target = definition("target");
		const mutator = {
			...definition("mutator"),
			satisfies: () => {
				target.providerId = "external";
				return { kind: "none" };
			},
		};
		expect((await resolve([mutator, target])).outcome).toBe("rejected");
	});
	it("rejects a previous resource definition changed by a later capability check", async () => {
		const first = {
			...definition("first"),
			satisfies: ({ port }: { port: string }) => ({
				kind: port === "service" ? "full" : "none",
			}),
		};
		const second = {
			...definition("second"),
			satisfies: ({ port }: { port: string }) => {
				if (port !== "storage") return { kind: "none" };
				first.cost.marginalPrice = "9";
				return { kind: "full" };
			},
		};
		const request = buildDeploymentRequestFromParts({
			bindleName: "shop",
			yard: placementYard("local", LOCAL_HOST_PROVIDER_ID),
			selectionMode: "compatible-or-generate",
			resources: [
				{ resourceId: "api", port: "service", features: [] },
				{ resourceId: "data", port: "storage", features: [] },
			],
		});
		const result = await resolveBindleDeployment(request, {
			brokerId: "broker:test",
			authorizeLocalHosting: approveLocalHosting,
			catalog: {
				catalogHash: "sha256:catalog",
				definitions: () => [first, second],
			},
		});
		expect(result.outcome).toBe("rejected");
	});
	it("selects the minimum exact decimal in either catalog order", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(fc.bigInt({ min: 0n, max: (1n << 52n) - 1n }), {
					minLength: 2,
					maxLength: 8,
				}),
				async (values) => {
					const defs = values.map((value, index) => {
						const result = definition(
							`id-${index}`,
							`0.${value.toString().padStart(16, "0")}`,
						);
						if (value === 0n) result.cost.pricingStatus = "verified-zero";
						return result;
					});
					const expected = values.reduce(
						(best, value, index) => (value < values[best] ? index : best),
						0,
					);
					for (const order of [defs, [...defs].reverse()]) {
						const result = await resolve(order);
						expect(result.placements[0]?.definitionId).toBe(`id-${expected}`);
					}
				},
			),
			{ seed: 614522, numRuns: 80 },
		);
	});
});
