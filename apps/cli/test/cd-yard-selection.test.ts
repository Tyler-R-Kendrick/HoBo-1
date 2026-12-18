import { camp } from "@hobo/camps";
import {
	parseProfileDefinition,
	type ResourceDefinitionSemantics,
} from "@hobo/control-plane";
import { yardBindingRowKey } from "@hobo/manifest-bindings";
import { parseCapabilityRequirement } from "@hobo/manifest-profiles";
import { yard } from "@hobo/yards/catalog";
import { registerProviderYard } from "@hobo-labs/platform-sdk/orchestration";
import { describe, expect, it } from "vitest";
import type { ApplicationBundle } from "../src/cd-application.js";
import type { YardDelivery } from "../src/cd-yard-contract.js";
import {
	checkYardCapacity,
	selectYardDelivery,
	type YardBudget,
	type YardSelectionScope,
	yardSelectionPolicy,
} from "../src/cd-yard-selection.js";
import { FIRST_PARTY_DEFINITIONS } from "../src/first-party-catalog.js";

const profile = "service.worker/v1";
const primary = "oak.main/v1";
const spare = "oak.spare/v1";
const region = "us-east";
const entry = Buffer.from(`registry.example/jobs@sha256:${"a".repeat(64)}`);
const app: ApplicationBundle = {
	spec: {
		schemaVersion: "hobo.application/v1",
		bindle: "app",
		version: "1",
		kind: "oci",
		platform: "linux",
		arch: "x64",
		entry: "image",
		files: ["image"],
	},
	files: new Map([["image", entry]]),
	entry,
};

function configured(spareProfile = profile) {
	return registerProviderYard(
		yard("east", {
			provider: "oak",
			regions: [region],
			camps: [camp("production", { labels: { tier: "gold" } })],
			bindings: [primary, spare].map((productId) => ({
				profile: productId === spare ? spareProfile : profile,
				productId,
				properties: { region },
			})),
		}),
		{
			mappings: {
				service: {
					build() {
						throw new Error("No builds during selection");
					},
				},
			},
			providers() {
				throw new Error("No provider sessions during selection");
			},
		},
	);
}

const target = configured();
function delivery(productId: string): YardDelivery {
	return {
		mode: "prebuilt",
		yard: target,
		productId,
		kinds: ["oci"],
		prepare() {
			throw new Error("Only select, never prepare");
		},
	};
}

const route = {
	yard: target,
	junction: "joined",
	members: [target],
	deliveries: [delivery(primary), delivery(spare)],
};
const scope = {
	route,
	app,
	station: "team",
	tenant: "acme",
	camp: "east/production",
	freight: `sha256:${"b".repeat(64)}`,
	resource: "jobs",
	nowMs: 10_000,
};
const requirement = parseCapabilityRequirement({
	requiredProfiles: [{ profileId: profile }],
	features: [
		{ key: "jobs", operator: "at-least", necessity: "required", value: 5 },
	],
});

function declaration(
	productId: string,
	override: Partial<ResourceDefinitionSemantics> = {},
) {
	const template = FIRST_PARTY_DEFINITIONS.find(
		(entry) => entry.providerId === "local" && entry.port === "service",
	);
	if (!template?.semantics) throw new Error("Missing service declaration");
	return parseProfileDefinition({
		...template,
		id: productId,
		providerId: "oak",
		regions: [region],
		semantics: {
			...template.semantics,
			productId,
			providerClass: "established",
			implementsProfiles: template.semantics.implementsProfiles.map(
				(entry) => ({
					...entry,
					conformance: "pass",
				}),
			),
			evidenceSignatureValid: true,
			evidenceExpiresAtMs: 20_000,
			structuredCapabilities: { jobs: 5 },
			placementConstraints: [
				{ key: "tier", operator: "equals", values: ["gold"] },
			],
			...override,
		},
	});
}

function offer(productId: string, estimatedMonthlyCostMicros: number) {
	return {
		binding: yardBindingRowKey({ profile, productId }),
		endpointUrl: "https://internal.example/quote",
		estimatedMonthlyCostMicros,
		remainingCreditsMicros: 0,
		healthy: true,
		availableUnits: 5,
		region,
		validFromMs: 5_000,
		expiresAtMs: 15_000,
	};
}
const current = offer(primary, 90);
const alternative = offer(spare, 70);
const budget: YardBudget = {
	budgetCeilingMicros: 100,
	incumbentBinding: current.binding,
	requiredUnits: 3,
	offers: [current, alternative],
};
const catalog = { definitions: [declaration(primary), declaration(spare)] };

function select(bid: Partial<YardBudget> = {}) {
	return selectYardDelivery({
		...scope,
		requirement,
		policy: { catalog, budget: () => ({ ...budget, ...bid }) },
	});
}

describe("Yard product selection", () => {
	it("accepts an unambiguous legacy binding and refuses to guess among products", async () => {
		const single = { ...route, deliveries: [delivery(primary)] };
		const result = await selectYardDelivery({ ...scope, route: single });
		expect(result.binding.productId).toBe(primary);
		expect(result.evidence).toBeUndefined();
		await expect(selectYardDelivery(scope)).rejects.toThrow(/one reachable/);
	});

	it("never claims products or camps outside the route", async () => {
		const foreign = { ...delivery(primary), yard: configured() };
		for (const input of [
			{ ...scope, route: { ...route, deliveries: [foreign] } },
			{ ...scope, route: { ...route, members: [configured()] } },
			{ ...scope, productId: "unknown" },
			{ ...scope, camp: "west/production" },
		]) {
			await expect(selectYardDelivery(input)).rejects.toThrow(/reachable/);
		}
	});

	it("matches against the registered catalog without requiring a price source", async () => {
		const policy = {
			catalog: {
				definitions: [
					declaration(primary),
					{ ...declaration(spare), providerId: "foreign" },
				],
			},
		};
		const result = await selectYardDelivery({ ...scope, policy });
		expect(result.evidence?.definitionId).toBe(primary);
		expect(result.evidence?.quoteDigest).toBeUndefined();
		await expect(
			selectYardDelivery({ ...scope, policy: { catalog } }),
		).rejects.toThrow(/one reachable/);
		await expect(selectYardDelivery({ ...scope, requirement })).rejects.toThrow(
			/capability/,
		);
	});

	it("never uses price alone to substitute a different profile", async () => {
		const yard = configured("service.scheduled/v1");
		const mixed = {
			...route,
			yard,
			members: [yard],
			deliveries: route.deliveries.map((entry) => ({ ...entry, yard })),
		};
		await expect(
			selectYardDelivery({
				...scope,
				route: mixed,
				policy: { budget: () => budget },
			}),
		).rejects.toThrow(/competing/);
		const result = await selectYardDelivery({
			...scope,
			route: mixed,
			policy: { catalog },
			requirement,
		});
		expect(result.delivery.productId).toBe(primary);
	});

	it("limits quotes to the exact granted product and honors its cost ceiling", async () => {
		const requests: YardSelectionScope[] = [];
		const policy = yardSelectionPolicy.parse({
			catalog,
			budget: async (request: YardSelectionScope) => {
				requests.push(request);
				return budget;
			},
		});
		const granted = { ...scope, productId: primary, requirement, policy };
		const result = await selectYardDelivery(granted);
		expect(result.delivery.productId).toBe(primary);
		expect(requests).toEqual([
			{
				station: "team",
				tenant: "acme",
				yard: "east",
				provider: "oak",
				junction: "joined",
				camp: scope.camp,
				freight: scope.freight,
				kind: "oci",
				bindle: "app",
				resource: "jobs",
				bindings: [{ binding: current.binding, productId: primary, profile }],
			},
		]);
		await expect(
			selectYardDelivery({
				...granted,
				policy: {
					catalog,
					budget: () => ({ ...budget, budgetCeilingMicros: 75 }),
				},
			}),
		).rejects.toThrow(/budget ceiling/);
	});

	it("pins the actual matched definition and quote on replay without exposing endpoints", async () => {
		const first = await select();
		const replay = await selectYardDelivery({
			...scope,
			nowMs: 12_000,
			requirement,
			policy: {
				catalog,
				budget: () => ({ ...budget, offers: [alternative, current] }),
			},
		});
		expect(first.delivery.productId).toBe(spare);
		expect(first.evidence).toMatchObject({
			definitionId: spare,
			region,
			netCostMicros: 70,
			reason: "lowest-cost-within-budget",
			expiresAtMs: 15_000,
		});
		expect(JSON.stringify(first.evidence)).not.toContain("internal.example");
		expect(replay.evidence).toEqual(first.evidence);
		const repriced = await select({ offers: [current, offer(spare, 75)] });
		expect(repriced.evidence?.quoteDigest).not.toBe(
			first.evidence?.quoteDigest,
		);
	});

	it("uses credits and the incumbent threshold from the shared budget router", async () => {
		const held = await select({ minSavingsToSwitchMicros: 21 });
		expect(held.evidence).toMatchObject({
			definitionId: primary,
			reason: "incumbent-held-hysteresis",
		});
		const switched = await select({ minSavingsToSwitchMicros: 20 });
		expect(switched.delivery.productId).toBe(spare);
		const credited = await select({
			offers: [{ ...current, remainingCreditsMicros: 60 }, alternative],
			budgetCeilingMicros: 35,
		});
		expect(credited.evidence).toMatchObject({
			definitionId: primary,
			reason: "credits-preferred",
			netCostMicros: 30,
		});
	});

	it.each([
		{ healthy: false },
		{ availableUnits: 2 },
		{ validFromMs: 10_001 },
		{ expiresAtMs: 10_000 },
		{ region: "us-west" },
		{ binding: "another-yard" },
	])("excludes an ineligible offer %o before ranking", async (override) => {
		const stale = { ...alternative, ...override };
		const result = await select({ offers: [current, stale] });
		expect(result.delivery.productId).toBe(primary);
		await expect(select({ offers: [stale] })).rejects.toThrow(/No available/);
	});

	it("denies malformed or ambiguous prices", async () => {
		await expect(select({ offers: [current, current] })).rejects.toThrow(
			/Duplicate/,
		);
		await expect(select({ offers: [offer(primary, -1)] })).rejects.toThrow();
	});

	it("does not let cheaper bids evade SDK capabilities, trust or placement", async () => {
		const rejected: Partial<ResourceDefinitionSemantics>[] = [
			{ evidenceSignatureValid: false },
			{ evidenceExpiresAtMs: 9_999 },
			{ structuredCapabilities: { jobs: 4 } },
			{
				placementConstraints: [
					{ key: "tier", operator: "in", values: ["silver"] },
				],
			},
			{
				placementConstraints: [
					{ key: "region", operator: "not-in", values: [region] },
				],
			},
			{
				placementConstraints: [
					{ key: "unknown", operator: "exists", values: [] },
				],
			},
		];
		for (const override of rejected) {
			const result = await selectYardDelivery({
				...scope,
				requirement,
				policy: {
					catalog: {
						definitions: [declaration(primary), declaration(spare, override)],
					},
					budget: () => budget,
				},
			});
			expect(result.delivery.productId).toBe(primary);
		}
	});
});

it("counts every service sharing a binding and region against the lowest capacity quote", () => {
	const pin = {
		binding: "compute",
		selection: { availableUnits: 3, requiredUnits: 2, region: "west" },
	};
	expect(() => checkYardCapacity([pin, pin])).toThrow(/capacity/);
	expect(() =>
		checkYardCapacity([
			pin,
			{ ...pin, selection: { ...pin.selection, availableUnits: 8 } },
		]),
	).toThrow(/capacity/);
	expect(() =>
		checkYardCapacity([
			pin,
			{ ...pin, selection: { ...pin.selection, region: "east" } },
		]),
	).not.toThrow();
});
