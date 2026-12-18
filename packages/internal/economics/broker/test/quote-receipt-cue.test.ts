import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import type { JsonObject } from "../src/json.js";

it("requires a complete independent quote for unknown catalog prices", () => {
	const schema = fileURLToPath(
		new URL("../data-models/broker.cue", import.meta.url),
	);
	const cue = process.env.HOBO_CUE_BIN ?? "cue";
	const directory = mkdtempSync(join(tmpdir(), "hobo-quote-receipt-cue-"));
	const receipt = {
		schema_version: "hobo.broker/v1",
		request_id: "r",
		broker_id: "b",
		catalog_hash: "sha256:c",
		policy_hash: "sha256:p",
		placement_policy_id: "policy",
		placements: [
			{
				resource_id: "r",
				provider_id: "p",
				definition_id: "d",
				region: "us",
				sku: "",
				unit: "unknown",
				marginal_price: "",
				pricing_status: "unknown",
			},
		],
		quote_hash: "sha256:q",
		pricing_binding_digest: "sha256:b",
		authorized_usd: 2,
	};
	const vet = (value: JsonObject) => {
		const file = join(directory, "receipt.json");
		writeFileSync(file, JSON.stringify(value));
		return spawnSync(
			cue,
			["vet", "-c", "-d", "#ResolutionReceipt", schema, file],
			{ encoding: "utf8", timeout: 15000 },
		);
	};
	try {
		const valid = vet(receipt);
		expect(valid.status, valid.stderr || valid.error?.message).toBe(0);
		for (const field of [
			"quote_hash",
			"pricing_binding_digest",
			"authorized_usd",
		] as const) {
			const missing = Object.fromEntries(
				Object.entries(receipt).filter(([key]) => key !== field),
			);
			expect(vet(missing).status, field).not.toBe(0);
		}
		const fabricated = {
			...receipt,
			placements: [{ ...receipt.placements[0], marginal_price: "0" }],
		};
		expect(vet(fabricated).status).not.toBe(0);
		const falseZero = {
			...receipt,
			placements: [
				{
					...receipt.placements[0],
					sku: "s",
					unit: "hour",
					marginal_price: "1",
					pricing_status: "verified-zero",
				},
			],
		};
		expect(vet(falseZero).status).not.toBe(0);
		const paddedUnknown = {
			...receipt,
			placements: [
				{
					...receipt.placements[0],
					sku: "s",
					unit: " UNKNOWN ",
					marginal_price: "1",
					pricing_status: "estimate",
				},
			],
		};
		expect(vet(paddedUnknown).status).not.toBe(0);
		const oversizedUnit = {
			...receipt,
			placements: [{ ...receipt.placements[0], unit: "x".repeat(129) }],
		};
		expect(vet(oversizedUnit).status).not.toBe(0);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it("requires an explicit Yard cost routing strategy", () => {
	const schema = fileURLToPath(
		new URL("../data-models/yard_placement.cue", import.meta.url),
	);
	const cue = process.env.HOBO_CUE_BIN ?? "cue";
	const directory = mkdtempSync(join(tmpdir(), "hobo-yard-routing-cue-"));
	const receipt = {
		schema_version: "yard",
		request_id: "r",
		broker_id: "b",
		selected_yard_id: "y",
		selected_provider_id: "p",
		selected_camp_id: "c",
		inventory_hash: "h",
		content_hash: "h",
		cost_routing: "catalog",
		budget_evaluation: "not-evaluated",
		funding_source: "local-proof",
		local_hosting_proof: {
			schema_version: "hobo.local-hosting-proof/v1",
			binding_digest: `sha256:${"a".repeat(64)}`,
			effect: "allow",
			obligations_satisfied: true,
			policy_hash: `sha256:${"b".repeat(64)}`,
			evidence_ref: "policy",
			liability_bound_micros: 0,
		},
	};
	const vet = (value: JsonObject) => {
		const file = join(directory, "receipt.json");
		writeFileSync(file, JSON.stringify(value));
		return spawnSync(
			cue,
			["vet", "-c", "-d", "#YardPlacementReceipt", schema, file],
			{ encoding: "utf8", timeout: 15000 },
		);
	};
	try {
		const valid = vet(receipt);
		expect(valid.status, valid.stderr || valid.error?.message).toBe(0);
		expect(vet({ ...receipt, cost_routing: "unexplained" }).status).not.toBe(0);
		expect(vet({ ...receipt, budget_evaluation: "evaluated" }).status).not.toBe(
			0,
		);
		expect(vet({ ...receipt, funding_source: "budget" }).status).not.toBe(0);
		expect(vet({ ...receipt, cost_routing: "whole-quote" }).status).not.toBe(0);
		const noProof = Object.fromEntries(
			Object.entries(receipt).filter(([key]) => key !== "local_hosting_proof"),
		);
		expect(vet(noProof).status).not.toBe(0);
		const missing = Object.fromEntries(
			Object.entries(receipt).filter(([key]) => key !== "cost_routing"),
		);
		expect(vet(missing).status).not.toBe(0);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
