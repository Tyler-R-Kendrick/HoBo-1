import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { create, fromJson, toJson } from "@bufbuild/protobuf";
import { expect, it } from "vitest";
import {
	FinancialRoutingDisclosureSchema,
	MatchDecidedSchema,
} from "../src/_generated/cloud_pb.js";
import { matchDecided } from "../src/events.js";

const cue = process.env.HOBO_CUE_BIN ?? "cue";
const schema = fileURLToPath(
	new URL("../data-models/cloud.cue", import.meta.url),
);
const catalog = {
	budgetEvaluation: "not-evaluated",
	budgetReservation: "not-created",
	pricingSource: "catalog",
	rankingOrder: ["specificity", "priority", "price", "definition-id"],
	unpricedCandidates: ["unknown"],
	unparseableCandidates: [],
	costOptimumClaimed: false,
};
const quoted = {
	...catalog,
	budgetEvaluation: "eligibility-checked",
	pricingSource: "hosting-quote",
	unpricedCandidates: [],
};
it.each([
	[catalog, true],
	[quoted, true],
	[{ ...catalog, budgetEvaluation: "eligibility-checked" }, false],
	[{ ...quoted, budgetEvaluation: "not-evaluated" }, false],
	[{ ...quoted, unpricedCandidates: ["unknown"] }, false],
	[{ ...quoted, unparseableCandidates: ["bad"] }, false],
	[{ ...catalog, budgetReservation: "held" }, false],
	[
		{
			...catalog,
			rankingOrder: ["price", "specificity", "priority", "definition-id"],
		},
		false,
	],
	[{ ...catalog, costOptimumClaimed: true }, false],
	[{ ...catalog, costOptimumClaimed: undefined }, false],
	[{ ...catalog, budgetReservation: undefined }, false],
	[{ ...catalog, rankingOrder: undefined }, false],
	[{ ...catalog, unpricedCandidates: undefined }, false],
	[{ ...quoted, budgetEvaluation: undefined }, false],
	[{ ...catalog, unexpected: true }, false],
	[{ ...catalog, pricingSource: "unknown" }, false],
] as const)("validates financial routing disclosure %#", (input, valid) => {
	const dir = mkdtempSync(join(tmpdir(), "hobo-financial-routing-"));
	try {
		const path = join(dir, "record.json");
		writeFileSync(path, JSON.stringify(input));
		const result = spawnSync(
			cue,
			["vet", "-c", "-d", "#FinancialRoutingDisclosure", schema, path],
			{ encoding: "utf8" },
		);
		if (result.error) throw result.error;
		expect(result.status, result.stderr).toBe(valid ? 0 : 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
it("round-trips the catalog disclosure through protobuf JSON", () => {
	const wire = create(FinancialRoutingDisclosureSchema, catalog);
	expect(toJson(FinancialRoutingDisclosureSchema, wire)).toHaveProperty(
		"costOptimumClaimed",
		false,
	);
	const decoded = fromJson(
		FinancialRoutingDisclosureSchema,
		toJson(FinancialRoutingDisclosureSchema, wire, {
			alwaysEmitImplicit: true,
		}),
	);
	expect(decoded).toMatchObject(catalog);
});

it("requires the disclosure on a match decision", () => {
	const decision = {
		deploymentId: "deployment",
		resource: "app",
		winner: "provider.compute",
		providerId: "provider",
		port: "compute",
		specificity: 1,
		ranking: [
			{
				definitionId: "definition",
				providerId: "provider",
				specificity: 1,
				priority: 0,
			},
		],
		rejectedCandidates: [],
		tie: false,
		catalogContentHash: "sha256:catalog",
		objective: "min-cost",
		rationale: "catalog ordering",
	};
	const dir = mkdtempSync(join(tmpdir(), "hobo-match-decision-"));
	try {
		const path = join(dir, "record.json");
		for (const [input, valid] of [
			[decision, false],
			[{ ...decision, financialRouting: catalog }, true],
		] as const) {
			writeFileSync(path, JSON.stringify(input));
			const result = spawnSync(
				cue,
				["vet", "-c", "-d", "#MatchDecided", schema, path],
				{ encoding: "utf8" },
			);
			if (result.error) throw result.error;
			expect(result.status, result.stderr).toBe(valid ? 0 : 1);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it.each([undefined, "product/v1"])(
	"serializes a protobuf match event with product %s",
	(productId) => {
		const wire = create(MatchDecidedSchema, {
			deploymentId: "deployment",
			resource: "app",
			winner: "provider.compute",
			providerId: "provider",
			port: "compute",
			specificity: 1,
			ranking: [
				{
					definitionId: "definition",
					providerId: "provider",
					specificity: 1,
					priority: 0,
				},
			],
			rejectedCandidates: [],
			tie: false,
			catalogContentHash: "sha256:catalog",
			objective: "min-cost",
			rationale: "catalog ordering",
			financialRouting: catalog,
			productId,
		});
		const event = matchDecided(wire);
		if (productId === undefined)
			expect(event.data).not.toHaveProperty("productId");
		else expect(event.data).toHaveProperty("productId", productId);
		const dir = mkdtempSync(join(tmpdir(), "hobo-match-wire-"));
		try {
			const path = join(dir, "record.json");
			writeFileSync(path, JSON.stringify(event.data));
			const result = spawnSync(
				cue,
				["vet", "-c", "-d", "#MatchDecided", schema, path],
				{ encoding: "utf8" },
			);
			if (result.error) throw result.error;
			expect(result.status, result.stderr).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	},
);

it("rejects an explicitly empty product ID at the event boundary", () => {
	const wire = create(MatchDecidedSchema, {
		objective: "min-cost",
		productId: "",
		financialRouting: catalog,
	});
	expect(() => matchDecided(wire)).toThrow("Invalid match.Decided product ID");
});
