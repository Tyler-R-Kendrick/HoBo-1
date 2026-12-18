import type { CdApiSchema, CdOpenApiDocument } from "./openapi.js";
import type {
	ReleaseActionReason,
	ReleaseActionVerb,
} from "./release-actions.js";

function actionRecord(
	properties: CdApiSchema,
	required = Object.keys(properties),
) {
	return { type: "object", required, properties, additionalProperties: false };
}

export function releaseActionOpenApi(
	reasons: Readonly<Record<ReleaseActionReason, readonly [number, string]>>,
): CdOpenApiDocument {
	const digest = { type: "string", pattern: "^sha256:[0-9a-f]{64}$" };
	const name = {
		type: "string",
		pattern: "^[A-Za-z0-9][A-Za-z0-9._+-]{0,95}$",
	};
	const version = {
		type: "integer",
		minimum: 0,
		maximum: Number.MAX_SAFE_INTEGER,
	};
	const plan = actionRecord({ planDigest: digest });
	const params = {
		"inspect-source": actionRecord({ subscription: name }),
		adopt: actionRecord({ candidateId: digest }),
		propose: actionRecord({ targetId: digest }),
		approve: plan,
		reject: plan,
		execute: plan,
		pause: plan,
		resume: plan,
		retry: plan,
		recover: plan,
		"resolve-uncertain": actionRecord({
			planDigest: digest,
			evidenceDigest: digest,
			outcome: { enum: ["accepted", "absent"] },
		}),
	} satisfies Record<ReleaseActionVerb, CdApiSchema>;
	const writes = {
		expectedVersion: version,
		reason: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9 .,_-]{0,255}$" },
		idempotencyKey: {
			type: "string",
			minLength: 1,
			maxLength: 128,
			pattern: "^(?=.*\\S)[^\\x00-\\x1f\\x7f]+$",
		},
	};
	const request = {
		oneOf: Object.entries(params).map(([verb, fields]) =>
			actionRecord({
				v: { const: 1 },
				app: name,
				verb: { const: verb },
				subjectId:
					verb === "inspect-source" || verb === "adopt" ? name : digest,
				params: fields,
				...(verb === "inspect-source" ? undefined : writes),
			}),
		),
	};
	const receipt = actionRecord(
		{
			v: { const: 1 },
			decision: { enum: ["inspected", "accepted", "uncertain", "denied"] },
			reason: { enum: Object.keys(reasons) },
			remediation: { type: "string", minLength: 1 },
			observedAt: version,
			app: name,
			subjectId: { oneOf: [name, digest] },
			operationId: digest,
			evidenceRefs: { type: "array", items: digest, maxItems: 64 },
		},
		["v", "decision", "reason", "remediation", "observedAt", "evidenceRefs"],
	);
	const response = {
		...receipt,
		oneOf: [
			{
				properties: {
					decision: { const: "accepted" },
					reason: { const: "ACCEPTED" },
				},
				required: ["app", "subjectId", "operationId"],
			},
			{
				properties: {
					decision: { const: "inspected" },
					reason: { const: "INSPECTED" },
				},
				required: ["app", "subjectId"],
				not: { required: ["operationId"] },
			},
			{
				properties: {
					decision: { const: "uncertain" },
					reason: { const: "UNKNOWN_OUTCOME" },
				},
			},
			{
				properties: {
					decision: { const: "denied" },
					reason: {
						not: { enum: ["INSPECTED", "ACCEPTED", "UNKNOWN_OUTCOME"] },
					},
				},
				not: { required: ["operationId"] },
			},
		],
	};
	const statuses = new Set(Object.values(reasons).map(([status]) => status));
	const responses = Object.fromEntries(
		Array.from(statuses, (status) => [
			String(status),
			{
				description: Object.entries(reasons)
					.filter(([, value]) => value[0] === status)
					.map(([reason]) => reason)
					.join(", "),
				content: {
					"application/json": {
						schema: { $ref: "#/components/schemas/ReleaseActionResponse" },
					},
				},
			},
		]),
	);
	return {
		openapi: "3.1.0",
		info: { title: "HoBo CD release actions", version: "1.0.0" },
		paths: {
			"/v1/cd/actions/{verb}": {
				post: {
					summary: "Apply an authorized release action",
					operationId: "releaseAction",
					parameters: [
						{
							name: "verb",
							in: "path",
							required: true,
							schema: { type: "string", enum: Object.keys(params) },
						},
					],
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: { $ref: "#/components/schemas/ReleaseActionRequest" },
							},
						},
					},
					responses,
				},
			},
		},
		components: {
			schemas: {
				ReleaseActionRequest: request,
				ReleaseActionResponse: response,
			},
		},
	};
}
