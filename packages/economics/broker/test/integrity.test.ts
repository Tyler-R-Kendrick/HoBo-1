import { describe, expect, it } from "vitest";

import { createBroker } from "../src/broker.js";
import { BROKER_EVENTS } from "../src/events.js";
import {
	createMeteredBillingPlane,
	foldMeteredUsage,
	METER_USAGE_RECORDED_EVENT,
} from "../src/metering.js";
import {
	isCatalogedRejectionCode,
	REJECTION_MATRIX,
	rejectionMatrixRow,
} from "../src/rejections.js";
import {
	generateResolutionSigningKey,
	signResolution,
	verifyResolution,
} from "../src/signing.js";
import type { BrokerCatalog, ResolutionReceipt } from "../src/types.js";

const catalog: BrokerCatalog = {
	catalogHash: "sha256:catalog-abc",
	definitions: () => [
		{
			id: "@hobo/cloud-cloudflare:hobo:http-service",
			providerId: "@hobo/cloud-cloudflare",
			port: "hobo:http-service",
			features: [],
			regions: ["us-east-1"],
			cost: { sku: "cf-svc", unit: "hour", marginalPrice: "0.02" },
			satisfies: (req) =>
				req.port === "hobo:http-service" ? { kind: "full" } : { kind: "none" },
		},
	],
};

const basePolicies = {
	schemaVersion: "hobo.broker/v1",
	brokerId: "broker:yard-1",
	placementPolicies: [
		{ id: "pp-bindle", scopeKind: "bindle", objective: "min-cost" },
	],
	billing: {
		quota: "deployments/day",
		quotaUsed: 0,
		quotaLimit: 10,
		budgetUsd: 100,
		spendCapUsd: 50,
	},
	delivery: { reconcilerMode: "conductor", syncMode: "manual" },
};

const baseRequest = {
	schemaVersion: "hobo.broker/v1",
	requestId: "req-1",
	scope: { bindleId: "bindle:site" },
	requirements: [{ resourceId: "api", port: "hobo:http-service" }],
	spendEstimateUsd: 10,
};

const RAIL =
	"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const makeBroker = (
	extra: Parameters<typeof createBroker>[0] extends infer O
		? Partial<O>
		: never = {},
) =>
	createBroker({
		trustCallerEstimates: true,
		policies: basePolicies,
		catalog,
		stationId: "station:test",
		railHash: RAIL,
		...extra,
	});

describe("receipt integrity — Ed25519 over canonical JSON", () => {
	it("signs resolutions & rejections and rejects tampered or foreign signatures", async () => {
		const key = generateResolutionSigningKey();
		const broker = makeBroker({ signingKey: key });
		const result = await broker.resolve(baseRequest);
		expect(result.outcome).toBe("resolved");
		expect(result.signature?.algorithm).toBe("ed25519");
		expect(result.signature?.payloadDigest).toMatch(/^sha256:/);
		expect(
			result.events.some((e) => e.type === BROKER_EVENTS.ResolutionSigned),
		).toBe(true);

		const receipt = result.receipt as ResolutionReceipt;
		const signature = result.signature;
		if (signature === undefined) throw new Error("expected a signature");
		expect(verifyResolution(receipt, signature, key.publicKeyPem)).toBe(true);
		const tampered: ResolutionReceipt = {
			...receipt,
			placements: receipt.placements.map((p) => ({
				...p,
				marginalPrice: "0.00",
			})),
		};
		expect(verifyResolution(tampered, signature, key.publicKeyPem)).toBe(false);

		const rejRes = await broker.resolve({
			...baseRequest,
			spendEstimateUsd: 500,
		});
		expect(rejRes.outcome).toBe("rejected");
		if (rejRes.rejection === undefined || rejRes.signature === undefined) {
			throw new Error("expected a signed rejection");
		}
		expect(
			verifyResolution(rejRes.rejection, rejRes.signature, key.publicKeyPem),
		).toBe(true);
		const foreign = signResolution(
			rejRes.rejection,
			generateResolutionSigningKey(),
		);
		expect(
			verifyResolution(
				{ ...rejRes.rejection, requestId: "req-forged" },
				foreign,
				key.publicKeyPem,
			),
		).toBe(false);
	});
});

describe("metered billing plane", () => {
	const usage = [
		{ type: METER_USAGE_RECORDED_EVENT, data: { costUsd: 30 } },
		{ type: METER_USAGE_RECORDED_EVENT, data: { costUsd: 45.5 } },
		{ type: "broker.Requested", data: {} },
		{ type: METER_USAGE_RECORDED_EVENT, data: { costUsd: "bad" } },
	];

	it("folds meter usage and authorizes against metered remaining budget", async () => {
		const fold = foldMeteredUsage(usage);
		expect([fold.spentUsd, fold.sampleCount, fold.unknownSampleCount]).toEqual([
			75.5, 2, 1,
		]);
		const broker = makeBroker({
			billingPlane: createMeteredBillingPlane(usage.slice(0, 3)),
		});
		expect((await broker.resolve(baseRequest)).outcome).toBe("resolved");
		const over = await broker.resolve({
			...baseRequest,
			requestId: "req-2",
			spendEstimateUsd: 30,
		});
		expect(over.outcome).toBe("rejected");
		expect(over.rejection?.reasons[0]?.code).toBe("budget-exceeded");
	});

	it("retains prior holds on failed replay and releases failed new holds", async () => {
		let available = true;
		const capped = {
			...basePolicies,
			billing: { ...basePolicies.billing, budgetUsd: 10, spendCapUsd: 10 },
		};
		const dynCatalog = {
			...catalog,
			definitions: () => (available ? catalog.definitions() : []),
		};
		const b1 = makeBroker({
			policies: capped,
			catalog: dynCatalog,
			billingPlane: createMeteredBillingPlane([]),
		});
		expect((await b1.resolve(baseRequest)).outcome).toBe("resolved");
		available = false;
		const replay = await b1.resolve(baseRequest);
		expect(replay.outcome).toBe("rejected");
		expect(replay.rejection?.reasons[0]?.code).toBe(
			"reservation-replay-requires-reconciliation",
		);
		available = true;
		const next = await b1.resolve({
			...baseRequest,
			requestId: "req-2",
			spendEstimateUsd: 1,
		});
		expect(next.outcome).toBe("rejected");
		expect(next.rejection?.reasons[0]?.code).toBe("budget-exceeded");

		available = false;
		const b2 = makeBroker({
			policies: capped,
			catalog: dynCatalog,
			billingPlane: createMeteredBillingPlane([]),
		});
		expect((await b2.resolve(baseRequest)).outcome).toBe("rejected");
		available = true;
		expect(
			(await b2.resolve({ ...baseRequest, requestId: "req-2" })).outcome,
		).toBe("resolved");
	});
});

describe("rejection matrix", () => {
	it("pins every code and covers emitted broker reject reasons", async () => {
		for (const row of REJECTION_MATRIX) {
			expect(row.code.length).toBeGreaterThan(0);
			expect(row.remediation.length).toBeGreaterThan(0);
			expect(rejectionMatrixRow(row.code)).toEqual(row);
		}
		const broker = makeBroker();
		const rejections = [
			await broker.resolve({ ...baseRequest, spendEstimateUsd: 500 }),
			await broker.resolve({
				...baseRequest,
				requirements: [{ resourceId: "q", port: "hobo:message-queue" }],
			}),
		];
		for (const result of rejections) {
			for (const reason of result.rejection?.reasons ?? []) {
				if (reason.plane === "contracts") continue;
				expect(
					isCatalogedRejectionCode(reason.code),
					`uncataloged rejection code ${reason.code}`,
				).toBe(true);
			}
		}
	});
});
