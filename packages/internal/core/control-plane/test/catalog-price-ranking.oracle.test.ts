import { parseManifest } from "@hobo/bindles";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import * as fc from "fast-check";
import {
	assessCostObjective,
	definitionPriceQuality,
	foldRegistryStream,
	plan,
} from "../src/index.js";

const law =
	"Catalog price evidence determines ranking and the cheapest-placement claim";
const manifest = parseManifest({
	schema: "hobo.manifest/v1",
	componentHost: { kind: "wasm", version: "1" },
	resources: {
		service: {
			type: "component.v1",
			image: "oci://example.test/app",
			runtime: "wasm",
			exports: ["wasi:http/incoming-handler"],
		},
	},
});

type Example = {
	marginalPrice?: string;
	pricingStatus?: string;
	quality: "priced" | "unpriced" | "unparseable";
	order?: number;
};
const examples = {
	absent: { quality: "unpriced" },
	unverified: { marginalPrice: "0", quality: "unpriced" },
	blank: { marginalPrice: "", quality: "unpriced" },
	unquoted: {
		marginalPrice: "3",
		pricingStatus: "unknown",
		quality: "unpriced",
	},
	unsupportedStatus: {
		marginalPrice: "1",
		pricingStatus: "pending",
		quality: "unpriced",
	},
	verified: {
		marginalPrice: "0.00",
		pricingStatus: "verified-zero",
		quality: "priced",
		order: 0,
	},
	unattestedAmount: { pricingStatus: "verified-zero", quality: "unpriced" },
	contradictory: {
		marginalPrice: "1",
		pricingStatus: "verified-zero",
		quality: "unparseable",
	},
	malformed: { marginalPrice: "3 USD", quality: "unparseable" },
	fraction: {
		marginalPrice: "0.0100",
		pricingStatus: "estimate",
		quality: "priced",
		order: 2,
	},
	half: { marginalPrice: "0.5", quality: "priced", order: 3 },
	equalHalf: { marginalPrice: "0.500", quality: "priced", order: 3 },
	negative: { marginalPrice: "-1", quality: "unparseable" },
	negativeZero: { marginalPrice: "-0.00", quality: "unparseable" },
	scientific: { marginalPrice: "1e-400", quality: "unparseable" },
	tiny: { marginalPrice: `0.${"0".repeat(125)}1`, quality: "priced", order: 1 },
	overlong: { marginalPrice: `0.${"0".repeat(400)}1`, quality: "unparseable" },
	large: { marginalPrice: "9007199254740992", quality: "priced", order: 4 },
	larger: { marginalPrice: "9007199254740993", quality: "priced", order: 5 },
} satisfies Record<string, Example>;
const exampleByName = new Map<string, Example>(Object.entries(examples));
type Scenario = { entries: string[]; objective: string; reverse: boolean };
const sample = fc.record({
	entries: fc.array(fc.constantFrom(...Object.keys(examples)), {
		maxLength: 7,
	}),
	objective: fc.constantFrom("cost", "min-cost", "latency"),
	reverse: fc.boolean(),
});

function candidate(name: string): Example {
	const example = exampleByName.get(name);
	if (!example) throw new Error(`fixture example missing: ${name}`);
	return example;
}

function rows(h: Scenario) {
	return h.entries.map((name, index) => ({
		id: `p${index}`,
		evidence: candidate(name),
	}));
}

oracleProperty({
	id: "catalog-price-ranking",
	owns: [
		"src/planner/price-quality.ts#catalogPrice",
		"src/planner/price-quality.ts#compareCatalogPrices",
		"src/planner/price-quality.ts#classifyPriceQuality",
		"src/planner/price-quality.ts#definitionPriceQuality",
		"src/planner/price-quality.ts#assessCostObjective",
	],
	law: {
		statement:
			"Equally capable candidates with a usable marginal price outrank unknown or invalid ones. Exact zero needs an explicit verified-zero declaration; equal costs use definition ID. Cost optimality is claimable only when every eligible candidate has a usable price.",
		authority:
			"ADR-0167, catalog price quality and cost-optimal claims; @hobo/pricing plain decimal monetary grammar; docs/design/hosting-provider-production.md, Critical walkthrough and design goals.",
		limits:
			"All capabilities have equal specificity and priority and use the same billing unit. This exercises unbudgeted catalog ordering; financially admitted hosting uses separately pinned quote evidence.",
	},
	histories: {
		arbitrary: sample,
		fixedSeeds: [3901],
		runs: 65,
		bases: 1,
		states: ["known and unknown prices"],
		constructed: (
			[
				["unquoted wins on ID only", ["absent", "half"]],
				["verified free", ["absent", "fraction", "verified"]],
				["unattested free", ["unattestedAmount", "fraction"]],
				["inexact float tie", ["larger", "large"]],
				["fractional tie", ["equalHalf", "half"]],
				["subnormal decimal", ["unverified", "tiny", "fraction"]],
				["overlong decimal", ["overlong", "tiny"]],
				[
					"mixed missing and malformed",
					[
						"contradictory",
						"unquoted",
						"malformed",
						"unsupportedStatus",
						"negative",
						"negativeZero",
						"blank",
					],
				],
				["scientific notation", ["scientific", "large"]],
				["one unknown", ["unverified"]],
				["empty list", []],
				["unsupported cost request", ["verified"], "cost"],
				["non-cost assessment", ["blank", "malformed"], "latency"],
			] satisfies [string, string[], string?][]
		).map(([name, entries, objective = "min-cost"]) => ({
			name,
			enters: name === "verified free" ? ["known and unknown prices"] : [],
			build: () => ({
				entries,
				objective,
				reverse: true,
			}),
		})),
	},
	label: (h) => `${h.objective}: ${h.entries.join(",")}`,
	model(h) {
		const input = rows(h);
		const unpriced = input
			.filter((row) => row.evidence.quality === "unpriced")
			.map((row) => row.id);
		const unparseable = input
			.filter((row) => row.evidence.quality === "unparseable")
			.map((row) => row.id);
		const priced = input.length - unpriced.length - unparseable.length;
		const reason = !input.length
			? "no-candidates"
			: unparseable.length
				? "unparseable-prices"
				: unpriced.length
					? "unpriced-candidates"
					: null;
		const sorted = [...input].sort(
			(left, right) =>
				(left.evidence.order ?? 10) - (right.evidence.order ?? 10) ||
				left.id.localeCompare(right.id),
		);
		const ranked = h.objective === "min-cost" && !!sorted.length;
		return {
			quality: input.map((row) => row.evidence.quality),
			ranking: ranked ? sorted.map((row) => row.id) : [],
			tie:
				ranked &&
				sorted.length >= 2 &&
				sorted[0]?.evidence.order === sorted[1]?.evidence.order,
			unclaimed: ranked && reason !== null,
			rejectedObjective: h.objective !== "min-cost",
			claimable:
				h.objective === "latency" ||
				(h.objective === "min-cost" && reason === null),
			reason:
				h.objective === "latency"
					? null
					: h.objective === "min-cost"
						? reason
						: "unsupported-objective",
			unpriced,
			unparseable,
			coverage: input.length ? priced / input.length : 0,
		};
	},
	driver(h, observe) {
		const input = rows(h);
		const incoming = h.reverse ? [...input].reverse() : input;
		const events = incoming.flatMap(({ id, evidence }) => {
			const { quality: _quality, order: _order, ...cost } = evidence;
			return [
				{
					type: "provider.Registered",
					data: {
						providerId: id,
						definitions: [
							{
								id,
								port: "compute",
								features: ["http"],
								regions: ["us"],
								cost: { sku: `${id}-compute`, unit: "hour", ...cost },
							},
						],
					},
				},
				{ type: "provider.Approved", data: { providerId: id } },
			];
		});
		const fold = foldRegistryStream(events);
		const definitions = [...fold.approved].flatMap(
			(providerId) => fold.installed.get(providerId) ?? [],
		);
		try {
			const verdict = assessCostObjective({
				objective: h.objective,
				candidates: definitions,
			});
			const result = plan(
				manifest,
				{ deploymentId: "catalog", objective: h.objective },
				{
					definitions: () => definitions,
					providers: () => [...fold.approved],
					catalogHash: "catalog-fixture",
				},
			);
			const decision = result.ok ? result.decisions[0] : undefined;
			observe("catalog", {
				quality: [...definitions]
					.sort((a, b) => a.id.localeCompare(b.id))
					.map(definitionPriceQuality),
				ranking: decision?.ranking.map((row) => row.definitionId) ?? [],
				tie: decision?.tie ?? false,
				unclaimed:
					decision?.rationale.startsWith("cost optimum unclaimed:") ?? false,
				rejectedObjective:
					!result.ok &&
					result.remediations.some(
						(row) => row.code === "placement.unsupported-objective",
					),
				claimable: verdict.claimable,
				reason: verdict.reason ?? null,
				unpriced: verdict.unpriced,
				unparseable: verdict.unparseable,
				coverage: verdict.coverage,
			});
		} catch (error) {
			observe("catalog", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	},
	reached: (h) =>
		h.entries.some((entry) => candidate(entry).quality === "priced") &&
		h.entries.some((entry) => candidate(entry).quality === "unpriced")
			? ["known and unknown prices"]
			: [],
	check: (_h, trace, expected) =>
		differs("catalog", law, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "award an unknown price first",
			law,
			history: { constructed: "verified free" },
			corrupt: (trace) =>
				trace.map((row) => ({
					...row,
					value: { ranking: ["p0", "p1", "p2"] },
				})),
		},
	],
});
