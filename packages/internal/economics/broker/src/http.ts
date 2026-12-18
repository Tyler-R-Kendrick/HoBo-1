import { createServer, type Server } from "node:http";
import { isUnavailablePricingUnit, MAX_PRICING_UNIT_LENGTH } from "@hobo/core";
import {
	cloneAsJson,
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
} from "@hobo/core/json";
import type { HoboBroker } from "./broker.js";
import { assessCatalogPrice } from "./catalog-price.js";
import { parseGuestResolutionEvidence } from "./guest-evidence.js";
import { BrokerParseError } from "./policies.js";
import { REJECTION_MATRIX } from "./rejections.js";
import {
	BROKER_SCHEMA_VERSION,
	type PlacementDecision,
	type PolicyHash,
	type ResolutionReceipt,
} from "./types.js";

export interface BrokerHttpRequest {
	method: string;
	path: string;
	body?: unknown;
}

export interface BrokerHttpResponse {
	status: number;
	body: JsonObject;
}

function jsonBody<T>(value: T): JsonObject {
	const body = cloneAsJson(value);
	return isJsonObject(body) ? body : { value: body };
}

function brandedPolicyHash(value: string): PolicyHash {
	return value as PolicyHash;
}

function parseHttpResolutionReceipt(value: JsonObject): ResolutionReceipt {
	if (
		value.schemaVersion !== BROKER_SCHEMA_VERSION ||
		!isJsonString(value.requestId) ||
		!isJsonString(value.brokerId) ||
		!isJsonString(value.catalogHash) ||
		!isJsonString(value.policyHash) ||
		!isJsonString(value.placementPolicyId) ||
		!isJsonString(value.stationId) ||
		!isJsonString(value.railHash)
	) {
		throw new BrokerParseError(
			"invalid-receipt",
			"deliver requires a complete resolution receipt",
		);
	}
	if (!Array.isArray(value.placements) || value.placements.length === 0) {
		throw new BrokerParseError(
			"invalid-receipt",
			"deliver requires placements",
		);
	}
	const placements = value.placements.map((placement): PlacementDecision => {
		if (
			!isJsonObject(placement) ||
			!isJsonString(placement.resourceId) ||
			!isJsonString(placement.providerId) ||
			!isJsonString(placement.definitionId) ||
			!isJsonString(placement.region) ||
			!isJsonString(placement.sku) ||
			!isJsonString(placement.unit) ||
			placement.unit.length > MAX_PRICING_UNIT_LENGTH ||
			!isJsonString(placement.marginalPrice) ||
			(placement.pricingStatus !== "unknown" &&
				placement.pricingStatus !== "estimate" &&
				placement.pricingStatus !== "verified-zero") ||
			[
				placement.resourceId,
				placement.providerId,
				placement.definitionId,
				placement.region,
				placement.unit,
			].some((field) => field.length === 0)
		) {
			throw new BrokerParseError(
				"invalid-receipt",
				"deliver requires complete placements",
			);
		}
		if (placement.pricingStatus === "unknown") {
			if (
				placement.marginalPrice !== "" ||
				value.quoteHash === undefined ||
				(isUnavailablePricingUnit(placement.unit) &&
					placement.unit !== "unknown")
			)
				throw new BrokerParseError(
					"invalid-receipt",
					"unknown catalog pricing requires an independent quote",
				);
		} else if (
			!placement.sku.trim() ||
			!assessCatalogPrice(
				placement.pricingStatus,
				placement.marginalPrice,
				placement.unit,
				placement.sku,
			).ok
		) {
			throw new BrokerParseError(
				"invalid-receipt",
				"deliver requires valid catalog pricing",
			);
		}
		return {
			resourceId: placement.resourceId,
			providerId: placement.providerId,
			definitionId: placement.definitionId,
			region: placement.region,
			sku: placement.sku,
			unit: placement.unit,
			marginalPrice: placement.marginalPrice,
			pricingStatus: placement.pricingStatus,
		};
	});
	const guest =
		value.guest === undefined
			? undefined
			: parseGuestResolutionEvidence(value.guest);
	const quoteHash = value.quoteHash;
	const pricingBindingDigest = value.pricingBindingDigest;
	const authorizedUsd = value.authorizedUsd;
	const hasPricing =
		quoteHash !== undefined ||
		pricingBindingDigest !== undefined ||
		authorizedUsd !== undefined;
	if (
		hasPricing &&
		(!isJsonString(quoteHash) ||
			!quoteHash.startsWith("sha256:") ||
			!isJsonString(pricingBindingDigest) ||
			!pricingBindingDigest.startsWith("sha256:") ||
			!isJsonNumber(authorizedUsd) ||
			!Number.isFinite(authorizedUsd) ||
			authorizedUsd < 0)
	) {
		throw new BrokerParseError(
			"invalid-receipt",
			"deliver requires complete pricing authorization",
		);
	}
	return {
		schemaVersion: BROKER_SCHEMA_VERSION,
		requestId: value.requestId,
		brokerId: value.brokerId,
		catalogHash: value.catalogHash,
		policyHash: brandedPolicyHash(value.policyHash),
		placementPolicyId: value.placementPolicyId,
		placements,
		...(guest === undefined ? undefined : { guest }),
		stationId: value.stationId,
		railHash: value.railHash,
		...(isJsonString(quoteHash) &&
		isJsonString(pricingBindingDigest) &&
		isJsonNumber(authorizedUsd)
			? { quoteHash, pricingBindingDigest, authorizedUsd }
			: undefined),
	};
}

function rejectionStatus(plane: string | undefined): number {
	return plane === "billing" ? 402 : 403;
}

export function createBrokerHttpHandler(
	broker: HoboBroker,
): (request: BrokerHttpRequest) => Promise<BrokerHttpResponse> {
	return async (request) => {
		try {
			if (request.method === "POST" && request.path === "/broker/resolve") {
				const resolution = await broker.resolve(cloneAsJson(request.body));
				if (resolution.outcome === "resolved") {
					return {
						status: 200,
						body: jsonBody({
							outcome: resolution.outcome,
							receipt: resolution.receipt,
							...(resolution.signature !== undefined
								? { signature: { ...resolution.signature } }
								: undefined),
							events: resolution.events,
						}),
					};
				}
				return {
					status: rejectionStatus(resolution.rejection?.reasons[0]?.plane),
					body: jsonBody({
						outcome: resolution.outcome,
						rejection: resolution.rejection,
						...(resolution.signature !== undefined
							? { signature: { ...resolution.signature } }
							: undefined),
						events: resolution.events,
					}),
				};
			}
			if (request.method === "POST" && request.path === "/broker/scale") {
				const { directive, events } = broker.scale(cloneAsJson(request.body));
				return {
					status: 200,
					body: jsonBody({ directive: { ...directive }, events }),
				};
			}
			if (request.method === "POST" && request.path === "/broker/deliver") {
				const payload = cloneAsJson(request.body);
				if (!isJsonObject(payload) || !isJsonString(payload.requestId)) {
					throw new BrokerParseError(
						"invalid-receipt",
						"deliver requires a resolution receipt object",
					);
				}
				const receipt = parseHttpResolutionReceipt(payload);
				const { ticket, events } = await broker.deliver(receipt);
				return {
					status: 200,
					body: jsonBody({ ticket: { ...ticket }, events }),
				};
			}
			if (
				request.method === "GET" &&
				request.path === "/broker/rejection-matrix"
			) {
				return {
					status: 200,
					body: { matrix: REJECTION_MATRIX.map((row) => ({ ...row })) },
				};
			}
			return {
				status: 404,
				body: {
					error: "not-found",
					message: `${request.method} ${request.path}`,
				},
			};
		} catch (error) {
			if (error instanceof BrokerParseError) {
				return {
					status: 400,
					body: { error: error.code, message: error.message },
				};
			}
			const code =
				error instanceof Error && "code" in error && isJsonString(error.code)
					? error.code
					: "broker-internal";
			return {
				status: 502,
				body: { error: code, message: String(error) },
			};
		}
	};
}

export function serveBroker(
	broker: HoboBroker,
	options: { port?: number } = {},
): Server {
	const handle = createBrokerHttpHandler(broker);
	const server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			const raw = Buffer.concat(chunks).toString("utf8");
			let body: JsonValue;
			try {
				body = raw.length > 0 ? JSON.parse(raw) : undefined;
			} catch {
				res.writeHead(400, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: "invalid-json" }));
				return;
			}
			void handle({
				method: req.method ?? "GET",
				path: req.url ?? "/",
				body,
			}).then((response) => {
				res.writeHead(response.status, {
					"content-type": "application/json",
				});
				res.end(JSON.stringify(response.body));
			});
		});
	});
	server.listen(options.port ?? 0);
	return server;
}
