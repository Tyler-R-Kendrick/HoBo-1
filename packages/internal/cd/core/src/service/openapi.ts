import type { JsonObject } from "@hobo/core";
import { RELEASE_ROLLOUT_STATUSES } from "./release-projection.js";

export type CdApiSchema = JsonObject;

export type CdOpenApiDocument = JsonObject;

function obj(
	required: readonly string[],
	properties: Readonly<Record<string, CdApiSchema>>,
): CdApiSchema {
	return { type: "object", required: [...required], properties };
}

function described(schema: CdApiSchema, description: string): CdApiSchema {
	return { ...schema, description };
}

const str = { type: "string" } satisfies CdApiSchema;
const strings = { type: "array", items: str } satisfies CdApiSchema;
const bool = { type: "boolean" } satisfies CdApiSchema;

function record(
	message: string,
	required: readonly string[] = [],
): CdApiSchema {
	return described(
		obj(required, {}),
		`hobo.cd.${message} as canonical protobuf JSON (camelCase, enum names, 64-bit integers as strings)`,
	);
}

function arrayOf(items: CdApiSchema): CdApiSchema {
	return { type: "array", items };
}

function ref(name: CdApiSchemaName): CdApiSchema {
	return { $ref: `#/components/schemas/${name}` };
}

type CdApiSchemaName =
	| "Reason"
	| "Refusal"
	| "CampCurrent"
	| "PipelineNodeView"
	| "PipelineView"
	| "TimelineEntry"
	| "FreightTimeline"
	| "FreightCustody"
	| "PromotionList"
	| "CampStatusView"
	| "DriftFinding"
	| "CampTopology"
	| "CampList"
	| "CampInventoryView"
	| "PlacementDecisionView"
	| "FanoutView"
	| "FailoverList"
	| "ComplianceList"
	| "HealthReport"
	| "ReleasePage"
	| "ReleaseView"
	| "PlanView"
	| "OperationView"
	| "StreamGap"
	| "StreamFrame";

const integer = { type: "integer" } satisfies CdApiSchema;
const digest = {
	type: "string",
	pattern: "^sha256:[0-9a-f]{64}$",
} satisfies CdApiSchema;
const identityFields = {
	releaseId: digest,
	app: str,
	version: str,
	recordedAt: str,
	withdrawn: bool,
};
const fields = {
	v: { const: 1 },
	...identityFields,
	identity: record("ReleaseRecord", ["v", "app", "members", "version"]),
	bindings: arrayOf(
		obj(["key", "evidenceRefs"], {
			key: str,
			freightId: str,
			evidenceRefs: arrayOf(digest),
		}),
	),
	legacy: arrayOf(digest),
	desired: arrayOf(
		obj(["stepId", "targetId", "memberKey"], {
			stepId: str,
			targetId: digest,
			memberKey: str,
			operation: str,
			operationId: digest,
			rolloutStatus: { type: "string", enum: [...RELEASE_ROLLOUT_STATUSES] },
			unit: str,
			percent: integer,
			predecessorId: str,
		}),
	),
	observed: obj(["targetId", "observedAt"], {
		targetId: digest,
		revision: str,
		currentVersion: str,
		previousVersion: str,
		observedAt: integer,
		exposure: obj(["unit", "numerator", "denominator"], {
			unit: str,
			numerator: integer,
			denominator: integer,
		}),
	}),
	assurance: str,
	health: str,
	pendingApprovals: integer,
	reasons: strings,
	nextActions: strings,
	installations: arrayOf(
		obj(
			["metric", "unit", "numerator", "denominator", "source", "observedAt"],
			{
				metric: str,
				unit: str,
				numerator: integer,
				denominator: integer,
				source: str,
				observedAt: str,
			},
		),
	),
	trails: arrayOf(
		obj(
			[
				"position",
				"type",
				"at",
				"releaseId",
				"planId",
				"stepId",
				"targetId",
				"memberKey",
				"camp",
				"station",
				"yard",
				"junction",
				"freightId",
			],
			{
				position: str,
				type: str,
				at: str,
				releaseId: digest,
				planId: digest,
				targetId: digest,
				memberKey: str,
				stepId: str,
				camp: str,
				station: str,
				yard: str,
				junction: str,
				freightId: digest,
				dependencyIds: strings,
				service: str,
				dependsOn: strings,
				sourceYard: str,
				sourceCamp: str,
				sourceSetId: str,
				provider: str,
				productId: str,
				binding: str,
				setId: str,
				predecessorSetId: str,
				gateDecisionId: str,
				trailHash: digest,
				planHash: digest,
				artifactDigest: digest,
				physicalIdHash: digest,
				reason: str,
				percent: integer,
				authority: str,
				generation: integer,
				migration: digest,
			},
		),
	),
	timeline: arrayOf(
		obj(["position", "type", "at", "releaseId"], {
			position: str,
			type: str,
			at: str,
			releaseId: digest,
			planId: digest,
			operationId: digest,
		}),
	),
};
const detailFields = [
	"v",
	...Object.keys(identityFields),
	"identity",
	"bindings",
	"desired",
	"assurance",
	"health",
	"installations",
	"reasons",
	"nextActions",
	"timeline",
];
export const CD_API_SCHEMAS: Readonly<Record<CdApiSchemaName, CdApiSchema>> =
	Object.freeze({
		Reason: obj(["code", "message", "remediation", "subject"], {
			code: str,
			message: str,
			remediation: str,
			subject: str,
		}),
		Refusal: obj(["ok", "reasons"], {
			ok: { const: false },
			reasons: arrayOf(ref("Reason")),
		}),
		CampCurrent: obj(["campId"], { campId: str, freightId: str, setId: str }),
		PipelineNodeView: obj(["name", "edges", "camps", "available"], {
			name: str,
			edges: obj(["fromSources", "fromNodes"], {
				fromSources: strings,
				fromNodes: strings,
			}),
			placement: str,
			decisionId: str,
			qualified: obj(["campIds"], { campIds: strings, freightId: str }),
			camps: arrayOf(ref("CampCurrent")),
			available: arrayOf(record("FreightAvailabilityRecord", ["freightId"])),
		}),
		PipelineView: obj(["pipeline", "nodes"], {
			pipeline: record("PipelineRecord", ["name"]),
			nodes: arrayOf(ref("PipelineNodeView")),
		}),
		TimelineEntry: obj(["at", "kind", "detail"], {
			at: str,
			kind: {
				type: "string",
				enum: [
					"recorded",
					"promotion",
					"qualified",
					"approved",
					"yanked",
					"retired",
				],
			},
			campId: str,
			detail: { type: "object" },
		}),
		FreightTimeline: obj(["freight", "camps", "timeline"], {
			freight: record("FreightRecord", ["freightId"]),
			camps: strings,
			timeline: arrayOf(ref("TimelineEntry")),
		}),
		FreightCustody: obj(
			[
				"freightId",
				"withdrawn",
				"expired",
				"replacementFreightIds",
				"artifacts",
			],
			{
				freightId: str,
				withdrawn: bool,
				expired: bool,
				replacesFreightId: str,
				replacementFreightIds: strings,
				artifacts: arrayOf(
					obj(
						[
							"digest",
							"kinds",
							"disposition",
							"bytesAvailable",
							"journaled",
							"provenanceDigests",
						],
						{
							digest: str,
							kinds: strings,
							disposition: {
								type: "string",
								enum: ["retained", "expired", "unavailable", "withdrawn"],
							},
							bytesAvailable: bool,
							journaled: bool,
							provenanceDigests: strings,
						},
					),
				),
			},
		),
		PromotionList: obj(["promotions"], {
			promotions: arrayOf(record("PromotionRecord", ["promotionId"])),
		}),
		DriftFinding: obj(
			[
				"resource",
				"driftClass",
				"fields",
				"kind",
				"classification",
				"outputsHash",
			],
			{
				resource: str,
				driftClass: str,
				fields: strings,
				kind: str,
				classification: str,
				outputsHash: str,
			},
		),
		CampStatusView: obj(["campId", "drift"], {
			campId: str,
			current: record("SetRecord"),
			drift: obj(["resources", "proposedDiff"], {
				resources: arrayOf(ref("DriftFinding")),
				proposedDiff: arrayOf(ref("DriftFinding")),
			}),
			observation: record("ReconcileObservationRecord"),
			inventory: record("CampStatusRecord"),
		}),
		CampTopology: obj(
			[
				"campId",
				"yardId",
				"stationId",
				"provider",
				"regions",
				"envType",
				"labels",
				"management",
			],
			{
				campId: str,
				physicalCampId: str,
				yardId: str,
				stationId: str,
				provider: str,
				regions: strings,
				envType: str,
				labels: { type: "object" },
				management: { type: "integer" },
			},
		),
		CampList: obj(["camps"], {
			camps: arrayOf(
				obj(["topology", "status"], {
					topology: ref("CampTopology"),
					status: record("CampStatusRecord"),
				}),
			),
		}),
		CampInventoryView: obj(["campId"], {
			campId: str,
			topology: ref("CampTopology"),
			status: record("CampStatusRecord"),
		}),
		PlacementDecisionView: obj(["decision"], {
			decision: record("PlacementDecisionRecord", ["decisionId", "placement"]),
		}),
		FanoutView: obj(["fanout"], {
			fanout: record("FanoutStatusRecord", ["fanoutId"]),
		}),
		FailoverList: obj(["failovers"], {
			failovers: arrayOf(record("FailoverRecord", ["failoverId"])),
		}),
		ComplianceList: obj(["compliance"], {
			compliance: arrayOf(record("ComplianceRecord", ["campId"])),
		}),
		HealthReport: obj(["ok", "checks"], {
			ok: bool,
			checks: arrayOf(
				obj(["name", "ok", "detail"], { name: str, ok: bool, detail: str }),
			),
		}),
		ReleasePage: obj(["v", "items"], {
			v: { const: 1 },
			items: arrayOf(obj(Object.keys(identityFields), identityFields)),
			nextCursor: str,
		}),
		ReleaseView: obj(detailFields, fields),
		PlanView: obj([...detailFields, "planId", "generation", "expiresAt"], {
			...fields,
			planId: digest,
			generation: integer,
			expiresAt: integer,
		}),
		OperationView: obj(
			[
				...detailFields,
				"planId",
				"operationId",
				"state",
				"stateVersion",
				"stepId",
				"targetId",
				"action",
				"at",
			],
			{
				...fields,
				planId: digest,
				operationId: digest,
				state: str,
				stateVersion: integer,
				stepId: str,
				targetId: digest,
				action: str,
				at: str,
				evidenceDigest: digest,
			},
		),
		StreamGap: obj(["code", "refresh"], {
			code: { const: "cursor-compacted" },
			refresh: str,
		}),
		StreamFrame: obj(["position", "streamId", "type", "ts"], {
			position: str,
			streamId: str,
			type: str,
			ts: str,
			data: {},
		}),
	});

function ok(value: CdApiSchemaName): CdApiSchema {
	return {
		description: "ok",
		content: {
			"application/json": {
				schema: obj(["ok", "value"], {
					ok: { const: true },
					value: ref(value),
				}),
			},
		},
	};
}

function refused(description: string): CdApiSchema {
	return {
		description,
		content: { "application/json": { schema: ref("Refusal") } },
	};
}

function query(name: string, description: string): CdApiSchema {
	return { name, in: "query", required: false, schema: str, description };
}

function pathParam(name: string, description: string): CdApiSchema {
	return { name, in: "path", required: true, schema: str, description };
}

function getOperation(
	summary: string,
	value: CdApiSchemaName,
	parameters: readonly CdApiSchema[],
	notFound: boolean,
	authenticated = false,
): CdApiSchema {
	const responses = {
		"200": ok(value),
		"400": refused("query-invalid"),
		"503": refused("store-unavailable"),
	};
	const withNotFound = notFound
		? { ...responses, "404": refused("not-found") }
		: responses;
	return {
		get: {
			summary,
			parameters: [...parameters],
			responses: authenticated
				? {
						...withNotFound,
						"401": refused("unauthenticated"),
						"405": refused("method-not-allowed"),
					}
				: withNotFound,
		},
	};
}

export function cdOpenApi(): CdOpenApiDocument {
	return {
		openapi: "3.1.0",
		info: {
			title: "HoBo CD read API",
			version: "0.1.0",
			description:
				"Read-only views and the SSE fact stream of @hobo/cd-core, mounted under /v1/cd/ by @hobo/ui-control-api beside the delivery feed. Envelope: {ok:true,value} | {ok:false,reasons}.",
		},
		paths: {
			"/v1/cd/openapi.json": {
				get: {
					summary: "This document",
					responses: { "200": { description: "OpenAPI 3.1 document" } },
				},
			},
			"/v1/cd/ready": {
				get: {
					summary: "Service readiness: store, reconciler leases, source health",
					responses: { "200": ok("HealthReport"), "503": refused("not-ready") },
				},
			},
			"/v1/cd/releases": getOperation(
				"Scoped releases sorted by recorded time then release ID",
				"ReleasePage",
				[
					query("app", "Limit results to one authorized app"),
					{
						name: "limit",
						in: "query",
						required: false,
						schema: { type: "integer", minimum: 1, maximum: 200, default: 50 },
					},
					query(
						"cursor",
						"Signed cursor from the previous page for this scope and filter",
					),
				],
				false,
				true,
			),
			"/v1/cd/releases/{releaseId}": getOperation(
				"Release identity, evidence and deployment timeline",
				"ReleaseView",
				[pathParam("releaseId", "Immutable release digest")],
				true,
				true,
			),
			"/v1/cd/plans/{planId}": getOperation(
				"Reviewed destination and approval state",
				"PlanView",
				[pathParam("planId", "Reviewed plan digest")],
				true,
				true,
			),
			"/v1/cd/operations/{operationId}": getOperation(
				"Observed operation state and permitted actions",
				"OperationView",
				[pathParam("operationId", "Logical operation digest")],
				true,
				true,
			),
			"/v1/cd/pipelines/{name}": getOperation(
				"Pipeline graph with per-node current Freight and availability",
				"PipelineView",
				[pathParam("name", "pipeline name")],
				true,
			),
			"/v1/cd/freight/{id}": getOperation(
				"Freight timeline across Camps",
				"FreightTimeline",
				[pathParam("id", "Freight id (sha256:…) or alias")],
				true,
			),
			"/v1/cd/freight/{id}/custody": getOperation(
				"Support-safe artifact custody and Freight lineage",
				"FreightCustody",
				[pathParam("id", "Freight id (sha256:…) or alias")],
				true,
			),
			"/v1/cd/promotions": getOperation(
				"Promotions, newest first",
				"PromotionList",
				[
					query("camp", "target Camp id"),
					query("limit", "1–1000, default 100"),
				],
				false,
			),
			"/v1/cd/camps": getOperation(
				"Camp inventory",
				"CampList",
				[
					query("set", "Camp set name"),
					query("taint", "NO_PLACE | NO_RUN | taint key"),
					query(
						"condition",
						"READY | REACHABLE | LEASED | CREDENTIAL_VALID | CLAIMS_CONSISTENT | POSTURE_COMPLIANT, optionally =true|false|unknown",
					),
				],
				false,
			),
			"/v1/cd/camps/{id}/status": getOperation(
				"Desired Set, journaled drift and inventory status",
				"CampStatusView",
				[pathParam("id", "Camp id")],
				true,
			),
			"/v1/cd/camps/{id}/inventory": getOperation(
				"Declared topology and observed status",
				"CampInventoryView",
				[pathParam("id", "Camp id")],
				true,
			),
			"/v1/cd/placements/{name}/decisions/{id}": getOperation(
				"A recorded placement decision",
				"PlacementDecisionView",
				[pathParam("name", "placement name"), pathParam("id", "decision id")],
				true,
			),
			"/v1/cd/fanouts/{id}": getOperation(
				"Fan-out status",
				"FanoutView",
				[pathParam("id", "fan-out id")],
				true,
			),
			"/v1/cd/failovers": getOperation(
				"Failovers, most recent first",
				"FailoverList",
				[query("state", "PROPOSED | REPLACING | … | ABANDONED")],
				false,
			),
			"/v1/cd/compliance": getOperation(
				"Compliance records",
				"ComplianceList",
				[query("camp", "Camp id"), query("rail", "Rail digest sha256:…")],
				false,
			),
			"/v1/cd/stream": {
				get: {
					summary: "Resume the CD stream with Last-Event-ID",
					parameters: [
						{
							name: "Last-Event-ID",
							in: "header",
							required: false,
							schema: str,
							description: "decimal journal position",
						},
						query(
							"after",
							"decimal journal position (when headers cannot be set)",
						),
						query("types", "comma-separated event types"),
						query(
							"scope",
							"Use releases for authenticated release, plan and operation updates",
						),
					],
					responses: {
						"200": {
							description:
								"text/event-stream of `id: <position>` / `event: <type>` / `data: StreamFrame`, ending with `event: end` or `event: gap` carrying StreamGap and a bounded refresh URL",
							content: { "text/event-stream": { schema: ref("StreamFrame") } },
						},
						"400": refused("last-event-id-invalid"),
						"401": refused("unauthenticated"),
					},
				},
			},
		},
		components: { schemas: { ...CD_API_SCHEMAS } },
	};
}
