import {
	create,
	fromBinary,
	fromJsonString,
	toBinary,
	toJson,
} from "@bufbuild/protobuf";
import { CueConstraintError } from "@hobo/core/cue";
import { cloneAsJson } from "@hobo/core/json";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { checkBindleDeploymentRequest } from "../src/_generated/cue/broker/parse.js";
import {
	BindleDeploymentRequestSchema,
	PlacementLabelEntrySchema,
	YardPlacementRequestSchema,
} from "../src/_generated/yard_placement_pb.js";
import {
	buildDeploymentRequestFromParts,
	contentHashOf,
	createLocalHostCatalog,
	decodeBindleDeploymentRequest,
	encodeBindleDeploymentRequest,
	LOCAL_HOST_PROVIDER_ID,
	parseBindleDeploymentRequest,
	prepareYardHostingWork,
	resolveBindleDeployment,
} from "../src/index.js";
import { approveLocalHosting } from "./helpers/local-hosting.js";
import { placementYard } from "./support/placement-yard.js";

const YARD_LAYOUT_FIELD = "requestedShape";

it("preserves Yard placement inputs through a protobuf round trip", () => {
	const document = {
		schemaVersion: "hobo.bindle-deployment-request/v1",
		requestId: "request-1",
		bindleName: "shop",
		manifestHash: "sha256:manifest",
		objective: "min-cost",
		spendEstimateUsd: 4,
		ownerTenantId: "tenant",
		yard: {
			requestId: "yard-request-1",
			selectionMode: "exact",
			requestedYardId: "yard:eu",
			[YARD_LAYOUT_FIELD]: {
				providerId: "provider",
				regions: ["eu"],
				require: ["secure"],
				prefer: [],
				canonicalLabels: [{ key: "owner", value: "team" }],
				residency: ["eu"],
				isolation: ["isolated"],
				network: ["private"],
				componentHosts: ["wasm"],
				propertiesJson: '{"replicas":2,"tier":"gold"}',
				camps: [
					{ id: "camp:prod", envType: "production", require: ["secure"] },
				],
			},
			bindleManifestHash: "sha256:manifest",
			bindleRequirementsHash: "sha256:requirements",
			allowGenerationRequested: false,
		},
		bindleRequirements: {
			require: ["database"],
			prefer: [],
			runtimes: ["wasm"],
			canonicalLabels: [{ key: "tier", value: "prod" }],
		},
		resources: [
			{
				resourceId: "db",
				port: "storage",
				features: ["encrypted"],
				region: "eu",
			},
		],
		camp: {
			selectionMode: "exact",
			campId: "camp:prod",
			layout: { envType: "production", require: ["secure"] },
		},
		requestDigest: "sha256:digest",
	};
	const encoded = fromJsonString(
		BindleDeploymentRequestSchema,
		JSON.stringify(document),
		{ ignoreUnknownFields: true },
	);
	const decoded = fromBinary(
		BindleDeploymentRequestSchema,
		toBinary(BindleDeploymentRequestSchema, encoded),
	);
	expect(
		toJson(BindleDeploymentRequestSchema, decoded, {
			alwaysEmitImplicit: true,
		}),
	).toMatchObject({
		yard: { [YARD_LAYOUT_FIELD]: document.yard[YARD_LAYOUT_FIELD] },
		bindleRequirements: document.bindleRequirements,
		resources: document.resources,
		camp: document.camp,
		requestDigest: "sha256:digest",
	});
});

const base = buildDeploymentRequestFromParts({
	bindleName: "shop",

	yard: placementYard("yard:local-main", LOCAL_HOST_PROVIDER_ID),
	resources: [{ resourceId: "api", port: "hobo:http-service", features: [] }],
});

function completeRequest() {
	return parseBindleDeploymentRequest(
		cloneAsJson({
			...base,
			spendEstimateUsd: 3.25,
			bindleRequirements: {
				require: ["database"],
				prefer: ["fast"],
				runtimes: ["wasm"],
				labels: { team: "payments" },
			},
			yard: {
				...base.yard,
				requestedLayout: {
					...base.yard.requestedLayout,
					runtimeId: "runtime:v1",
					regions: ["eu"],
					require: ["secure"],
					prefer: ["fast"],
					residency: ["eu"],
					isolation: ["isolated"],
					network: ["private"],
					labels: { purpose: "shop" },
					properties: { nested: { number: 3, flag: true, array: ["x", null] } },
					camps: [
						{
							id: "payments",
							env: "blue",
							envType: "production",
							require: ["secure"],
							labels: { team: "ops" },
							runtimeRequirements: ["node"],
						},
					],
				},
			},
			camp: {
				selectionMode: "exact",
				campId: "camp:production",
				layout: {
					id: "payments",
					env: "blue",
					envType: "production",
					require: ["secure"],
					prefer: ["fast"],
					labels: { team: "ops" },
					runtimeRequirements: ["node"],
				},
			},
			resources: [
				{
					resourceId: "database",
					port: "storage",
					features: ["encrypted"],
					region: "eu",
				},
				{ resourceId: "api", port: "http", features: [] },
			],
		}),
	);
}

describe("complete Yard placement request wire binding", () => {
	it("preserves the full request and the digest authorized by quoting", () => {
		const request = completeRequest();
		const decoded = decodeBindleDeploymentRequest(
			encodeBindleDeploymentRequest(request),
		);
		expect(decoded).toEqual(request);
		expect(contentHashOf(decoded)).toBe(contentHashOf(request));
		expect(Object.isFrozen(decoded)).toBe(true);
	});

	it("preserves both quoted work and the selected Camp through the public API", async () => {
		const request = parseBindleDeploymentRequest(
			cloneAsJson({
				...base,
				camp: {
					selectionMode: "compatible",
					layout: { envType: "production" },
				},
			}),
		);
		const decoded = decodeBindleDeploymentRequest(
			encodeBindleDeploymentRequest(request),
		);
		const catalog = createLocalHostCatalog();
		const prepare = (input: typeof request) =>
			prepareYardHostingWork({
				request: input,
				brokerId: "broker:test",
				ownerTenantId: "local",
				catalog,
				yardId: "yard:local-main",
				providerId: LOCAL_HOST_PROVIDER_ID,
			});
		const originalWork = prepare(request);
		const decodedWork = prepare(decoded);
		if ("error" in originalWork || "error" in decodedWork)
			throw new Error("work planning failed");
		expect(decodedWork.workDigest).toBe(originalWork.workDigest);
		const result = await resolveBindleDeployment(decoded, {
			brokerId: "broker:test",
			catalog,
			authorizeLocalHosting: approveLocalHosting,
		});
		expect(result.outcome).toBe("resolved");
		expect(result.receipt?.selectedCampId).toBe(
			"yard:local-main/camp:production",
		);
	});

	it("round-trips generated constraints, environments, and resource requests", () => {
		fc.assert(
			fc.property(
				fc.constantFrom("dev", "staging", "production", "é"),
				fc.array(fc.constantFrom("fast", "secure", "regional"), {
					maxLength: 3,
				}),
				fc.boolean(),
				fc.integer({ min: 0, max: 100_000 }),
				(environment, constraints, regional, cents) => {
					const request = parseBindleDeploymentRequest(
						cloneAsJson({
							...base,
							spendEstimateUsd: cents / 100,
							yard: {
								...base.yard,
								requestedLayout: {
									...base.yard.requestedLayout,
									require: constraints,
									properties: { env: environment, nested: [null, cents] },
								},
							},
							camp: {
								selectionMode: "compatible",
								layout: { envType: environment, env: "" },
							},
							resources: [
								{
									resourceId: "api",
									port: "http",
									features: constraints,
									...(regional ? { region: "eu" } : undefined),
								},
							],
						}),
					);
					expect(
						decodeBindleDeploymentRequest(
							encodeBindleDeploymentRequest(request),
						),
					).toEqual(request);
				},
			),
			{ seed: 614_578, numRuns: 100 },
		);
	});

	it("distinguishes an explicit zero estimate from a missing estimate", () => {
		const message = fromBinary(
			BindleDeploymentRequestSchema,
			encodeBindleDeploymentRequest(base),
		);
		expect(message.spendEstimateUsd).toBe(0);
		expect(
			decodeBindleDeploymentRequest(
				toBinary(BindleDeploymentRequestSchema, message),
			).spendEstimateUsd,
		).toBe(0);
		message.spendEstimateUsd = undefined;
		expect(() =>
			decodeBindleDeploymentRequest(
				toBinary(BindleDeploymentRequestSchema, message),
			),
		).toThrow(/spend_estimate_usd/);
	});

	it("refuses old, incomplete, tampered, and unsupported work snapshots", () => {
		const encoded = encodeBindleDeploymentRequest(completeRequest());
		const mutate = (change: (message: ReturnType<typeof fromWire>) => void) => {
			const message = fromWire(encoded);
			change(message);
			return toBinary(BindleDeploymentRequestSchema, message);
		};
		const old = toBinary(
			BindleDeploymentRequestSchema,
			create(BindleDeploymentRequestSchema, {
				schemaVersion: base.schemaVersion,
				requestId: base.requestId,
			}),
		);
		expect(() => decodeBindleDeploymentRequest(old)).toThrow(
			CueConstraintError,
		);
		for (const bytes of [
			mutate((m) => {
				m.yard = undefined;
			}),
			mutate((m) => {
				m.bindleRequirements = undefined;
			}),
			mutate((m) => {
				if (m.camp) m.camp.layout = undefined;
			}),
			mutate((m) => {
				m.requestDigest = "sha256:invalid";
			}),
			mutate((m) => {
				if (m.resources[0]) m.resources[0].port = "different";
			}),
			mutate((m) => {
				if (m.camp?.layout) m.camp.layout.envType = "staging";
			}),
			mutate((m) => {
				if (m.yard) m.yard.selectionMode = "unknown";
			}),
			mutate((m) => {
				m.spendEstimateUsd = -1;
			}),
			encoded.subarray(0, encoded.length - 1),
		])
			expect(() => decodeBindleDeploymentRequest(bytes)).toThrow();
	});

	it("refuses unknown root and nested placement fields", () => {
		const encoded = encodeBindleDeploymentRequest(completeRequest());
		const extra = [0x98, 0x06, 0x01];
		expect(() =>
			decodeBindleDeploymentRequest(Uint8Array.from([...encoded, ...extra])),
		).toThrow(/unknown/);
		const message = fromWire(encoded);
		if (!message.yard) throw new Error("missing Yard");
		const yardBytes = toBinary(YardPlacementRequestSchema, message.yard);
		message.yard = fromBinary(
			YardPlacementRequestSchema,
			Uint8Array.from([...yardBytes, ...extra]),
		);
		expect(() =>
			decodeBindleDeploymentRequest(
				toBinary(BindleDeploymentRequestSchema, message),
			),
		).toThrow(/unknown/);
	});

	it("rejects incomplete or ambiguous value encodings", () => {
		const encoded = encodeBindleDeploymentRequest(completeRequest());
		const change = (mutate: (message: ReturnType<typeof fromWire>) => void) => {
			const message = fromWire(encoded);
			mutate(message);
			return toBinary(BindleDeploymentRequestSchema, message);
		};
		for (const bytes of [
			change((message) => {
				if (message.yard?.[YARD_LAYOUT_FIELD])
					message.yard[YARD_LAYOUT_FIELD].propertiesJson = undefined;
			}),
			change((message) => {
				if (message.yard?.[YARD_LAYOUT_FIELD])
					message.yard[YARD_LAYOUT_FIELD].propertiesJson = '{"x":1,"x":2}';
			}),
			change((message) => {
				const layout = message.yard?.[YARD_LAYOUT_FIELD];
				if (layout?.propertiesJson !== undefined)
					layout.propertiesJson = ` ${layout.propertiesJson}`;
			}),
			change((message) => {
				if (message.bindleRequirements)
					message.bindleRequirements.canonicalLabels.push(
						create(PlacementLabelEntrySchema, {
							key: "team",
							value: "payments",
						}),
					);
			}),
		])
			expect(() => decodeBindleDeploymentRequest(bytes)).toThrow();
	});

	it("refuses a negative estimate even when its digest is recomputed", () => {
		const request = completeRequest();
		const message = fromWire(encodeBindleDeploymentRequest(request));
		message.spendEstimateUsd = -1;
		message.requestDigest = contentHashOf({ ...request, spendEstimateUsd: -1 });
		expect(() =>
			decodeBindleDeploymentRequest(
				toBinary(BindleDeploymentRequestSchema, message),
			),
		).toThrow(/spend_estimate_usd/);
	});

	it("refuses an exact Camp without an ID even when its digest matches", () => {
		const request = completeRequest();
		const message = fromWire(encodeBindleDeploymentRequest(request));
		if (!request.camp || !message.camp) throw new Error("missing Camp");
		const { campId: _campId, ...camp } = request.camp;
		message.camp.campId = undefined;
		message.requestDigest = contentHashOf({ ...request, camp });
		expect(() =>
			decodeBindleDeploymentRequest(
				toBinary(BindleDeploymentRequestSchema, message),
			),
		).toThrow(/camp_id/);
	});

	it("refuses an exact Yard without an ID even when its digest matches", () => {
		const request = completeRequest();
		const message = fromWire(encodeBindleDeploymentRequest(request));
		if (!message.yard) throw new Error("missing Yard");
		const { requestedYardId: _id, ...yard } = request.yard;
		message.yard.requestedYardId = undefined;
		message.requestDigest = contentHashOf({ ...request, yard });
		expect(() =>
			decodeBindleDeploymentRequest(
				toBinary(BindleDeploymentRequestSchema, message),
			),
		).toThrow(/requested_yard_id/);
	});

	it("refuses invalid residency even when the digest matches", () => {
		const request = completeRequest();
		const message = fromWire(encodeBindleDeploymentRequest(request));
		const layout = message.yard?.[YARD_LAYOUT_FIELD];
		if (!layout) throw new Error("missing Yard layout");
		layout.residency = ["atlantis"];
		message.requestDigest = contentHashOf({
			...request,
			yard: {
				...request.yard,
				requestedLayout: {
					...request.yard.requestedLayout,
					residency: ["atlantis"],
				},
			},
		});
		expect(() =>
			decodeBindleDeploymentRequest(
				toBinary(BindleDeploymentRequestSchema, message),
			),
		).toThrow(/invalid tag/);
	});

	it("refuses noncanonical wire fields even with a matching normalized digest", () => {
		const request = completeRequest();
		const message = fromWire(encodeBindleDeploymentRequest(request));
		if (!message.bindleRequirements) throw new Error("missing requirements");
		message.bindleRequirements.require = ["z", "a"];
		const normalized = parseBindleDeploymentRequest(
			cloneAsJson({
				...request,
				bindleRequirements: {
					...request.bindleRequirements,
					require: ["z", "a"],
				},
			}),
		);
		message.requestDigest = contentHashOf(normalized);
		expect(() =>
			decodeBindleDeploymentRequest(
				toBinary(BindleDeploymentRequestSchema, message),
			),
		).toThrow(/noncanonical/);
	});

	it("refuses an empty tenant even with a matching digest", () => {
		const request = completeRequest();
		const message = fromWire(encodeBindleDeploymentRequest(request));
		message.ownerTenantId = "";
		message.requestDigest = contentHashOf({ ...request, ownerTenantId: "" });
		expect(() =>
			decodeBindleDeploymentRequest(
				toBinary(BindleDeploymentRequestSchema, message),
			),
		).toThrow(/tenant/);
	});

	it("does not treat a recomputed embedded digest as authorization", () => {
		const request = completeRequest();
		const message = fromWire(encodeBindleDeploymentRequest(request));
		message.ownerTenantId = "other-tenant";
		message.requestDigest = contentHashOf({
			...request,
			ownerTenantId: "other-tenant",
		});
		const decoded = decodeBindleDeploymentRequest(
			toBinary(BindleDeploymentRequestSchema, message),
		);
		expect(decoded.ownerTenantId).toBe("other-tenant");
		expect(contentHashOf(decoded)).not.toBe(contentHashOf(request));
	});

	it("refuses noncanonical requests and invalid estimates at the encoder", () => {
		expect(() =>
			encodeBindleDeploymentRequest({ ...base, spendEstimateUsd: -1 }),
		).toThrow(/spend_estimate_usd/);
		expect(() =>
			encodeBindleDeploymentRequest({ ...base, spendEstimateUsd: Number.NaN }),
		).toThrow(/spend_estimate_usd/);
		expect(() =>
			encodeBindleDeploymentRequest({
				...base,
				yard: {
					...base.yard,
					requestedLayout: {
						...base.yard.requestedLayout,
						require: ["z", "a"],
					},
				},
			}),
		).toThrow(/canonical/);
		expect(() =>
			encodeBindleDeploymentRequest({ ...base, bindleName: "\ud800" }),
		).toThrow(/Unicode/);
	});
});

function fromWire(bytes: Uint8Array) {
	return fromBinary(BindleDeploymentRequestSchema, bytes);
}

describe("Yard request CUE contract", () => {
	const wireJson = (message: ReturnType<typeof fromWire>) =>
		toJson(BindleDeploymentRequestSchema, message, {
			alwaysEmitImplicit: true,
			useProtoFieldName: true,
		});
	const document = wireJson(
		fromWire(encodeBindleDeploymentRequest(completeRequest())),
	);
	const missingProperties = fromWire(
		encodeBindleDeploymentRequest(completeRequest()),
	);
	if (!missingProperties.yard?.[YARD_LAYOUT_FIELD])
		throw new Error("missing Yard layout");
	missingProperties.yard[YARD_LAYOUT_FIELD].propertiesJson = undefined;
	const missingEstimate = fromWire(
		encodeBindleDeploymentRequest(completeRequest()),
	);
	missingEstimate.spendEstimateUsd = undefined;
	const badDigest = fromWire(encodeBindleDeploymentRequest(completeRequest()));
	badDigest.requestDigest = "sha256:bad";

	it("accepts the complete protobuf JSON representation", () => {
		expect(checkBindleDeploymentRequest(document).ok).toBe(true);
	});

	it("refuses an exact Camp without an ID", () => {
		const message = fromWire(encodeBindleDeploymentRequest(completeRequest()));
		if (!message.camp) throw new Error("missing Camp");
		message.camp.campId = undefined;
		const result = checkBindleDeploymentRequest(wireJson(message));
		expect(result.ok).toBe(false);
		if (!result.ok)
			expect(result.violations[0]).toMatchObject({
				path: "/camp",
				keyword: "required",
			});
	});

	it("refuses an exact Yard without an ID", () => {
		const message = fromWire(encodeBindleDeploymentRequest(completeRequest()));
		if (!message.yard) throw new Error("missing Yard");
		message.yard.requestedYardId = undefined;
		const result = checkBindleDeploymentRequest(wireJson(message));
		expect(result.ok).toBe(false);
		if (!result.ok)
			expect(result.violations[0]).toMatchObject({
				path: "/yard",
				keyword: "required",
			});
	});

	it.each([
		["missing properties", missingProperties],
		["missing estimate", missingEstimate],
		["bad digest", badDigest],
	])("refuses a %s", (_description, message) => {
		expect(checkBindleDeploymentRequest(wireJson(message)).ok).toBe(false);
	});
});
