import type { JsonObject, JsonValue } from "@hobo/core/json";
import {
	isJsonNumber,
	isJsonObject,
	isJsonString,
} from "@hobo/core/json-value";
import { PrismaProviderError, redactProviderText } from "./errors.js";
import { assertAllowedProviderUrl, DEFAULT_CLAIM_URL_POLICY } from "./urls.js";

export const CREATE_DB_OUTPUT_MODES = ["json"] as const;

export type CreateDbOutputMode = (typeof CREATE_DB_OUTPUT_MODES)[number];

/**
 * The CLI's success document. `deletionDate` is computed by the CLI from its
 * own clock (`Date.now() + ttl`), not returned by the service — see
 * {@link PrismaCreateResult.expirySource}.
 */
export type PrismaCreateResult = {
	readonly connectionString: string | null;
	readonly claimUrl: string;
	readonly deletionDateIso: string;
	readonly deletionDateMs: number;
	readonly region: string;
	readonly name: string;
	readonly projectId: string;
	readonly expirySource: "cli-local-clock";
	readonly outputMode: CreateDbOutputMode;
};

const PROJECT_ID = /^proj_[A-Za-z0-9_-]{1,120}$/u;
const REGION = /^[a-z]{2}-[a-z]+-\d$/u;
const NAME = /^[\x20-\x7e]{1,128}$/u;

function contractError(
	message: string,
	detail?: { preview?: string; field?: string },
): never {
	throw new PrismaProviderError("PROVIDER_CONTRACT_CHANGED", message, {
		...(detail !== undefined ? { detail } : undefined),
	});
}

export type PrismaCliFailure = {
	readonly error: string;
	readonly message: string;
	readonly status?: number;
	readonly retryAfterMs?: number;
};

export function providerErrorForCliFailure(
	failure: PrismaCliFailure,
): PrismaProviderError {
	const detail = {
		error: failure.error,
		...(failure.status !== undefined ? { status: failure.status } : undefined),
	};
	const message = `create-db failed: ${redactProviderText(failure.message, 160)}`;
	if (failure.error.toLowerCase() === "rate_limit_exceeded") {
		return new PrismaProviderError("PROVIDER_RATE_LIMITED", message, {
			retryable: true,
			...(failure.retryAfterMs !== undefined
				? { retryAfterMs: failure.retryAfterMs }
				: undefined),
			detail,
		});
	}
	if (failure.status === 401 || failure.status === 403) {
		return new PrismaProviderError("PROVIDER_AUTH_FAILED", message, { detail });
	}
	if (failure.status === 409) {
		return new PrismaProviderError("PROVISIONING_CONFLICT", message, {
			detail,
		});
	}
	if (failure.status !== undefined && failure.status >= 500) {
		return new PrismaProviderError("PROVIDER_OPERATION_AMBIGUOUS", message, {
			detail,
		});
	}
	if (failure.error === "invalid_json") {
		return new PrismaProviderError("PROVIDER_CONTRACT_CHANGED", message, {
			detail,
		});
	}
	return new PrismaProviderError("PROVIDER_CONTRACT_CHANGED", message, {
		detail,
	});
}

function finishResult(
	fields: {
		readonly connectionString: string | null;
		readonly claimUrl: string;
		readonly deletionDate: string;
		readonly region: string;
		readonly name: string;
		readonly projectId: string;
	},
	outputMode: CreateDbOutputMode,
): PrismaCreateResult {
	if (!PROJECT_ID.test(fields.projectId)) {
		contractError(
			"create-db returned a project id that is not a `proj_…` identifier",
		);
	}
	if (!REGION.test(fields.region)) {
		contractError("create-db returned an unrecognised region identifier");
	}
	if (!NAME.test(fields.name)) {
		contractError(
			"create-db returned a database name outside the printable ASCII bound",
		);
	}
	const deletionDateMs = Date.parse(fields.deletionDate);
	if (!Number.isFinite(deletionDateMs)) {
		contractError(
			"create-db returned a deletion date that is not an ISO 8601 instant",
		);
	}
	if (
		fields.connectionString !== null &&
		fields.connectionString.length > 2048
	) {
		contractError(
			"create-db returned a connection string over the 2048 byte cap",
		);
	}
	const claimUrl = assertAllowedProviderUrl(
		fields.claimUrl,
		DEFAULT_CLAIM_URL_POLICY,
	);
	if (!claimUrl.searchParams.get("projectID")) {
		contractError("create-db claim URL carries no projectID");
	}
	return {
		connectionString: fields.connectionString,
		claimUrl: claimUrl.toString(),
		deletionDateIso: new Date(deletionDateMs).toISOString(),
		deletionDateMs,
		region: fields.region,
		name: fields.name,
		projectId: fields.projectId,
		expirySource: "cli-local-clock",
		outputMode,
	};
}

function requireRecordString(record: JsonObject, key: string): string {
	const value = Object.hasOwn(record, key) ? record[key] : undefined;
	if (!isJsonString(value) || value.length === 0) {
		contractError(`create-db JSON mode is missing the string field \`${key}\``);
	}
	return value;
}

export function parseCreateDbJson(stdout: string): PrismaCreateResult {
	const trimmed = stdout.trim();
	if (trimmed.length === 0) {
		contractError("create-db produced no output in JSON mode");
	}
	let decoded: JsonValue;
	try {
		decoded = JSON.parse(trimmed) as JsonValue;
	} catch {
		contractError("create-db JSON mode did not emit a single JSON document", {
			preview: redactProviderText(trimmed, 80),
		});
	}
	if (!isJsonObject(decoded)) {
		contractError("create-db JSON mode did not emit an object");
	}
	const record = decoded;

	if (record.success === false) {
		const rateLimitInfo = isJsonObject(record.rateLimitInfo)
			? record.rateLimitInfo
			: undefined;
		const retryAfterMs = isJsonNumber(rateLimitInfo?.retryAfterMs)
			? rateLimitInfo.retryAfterMs
			: undefined;
		throw providerErrorForCliFailure({
			error: isJsonString(record.error) ? record.error : "unknown",
			message: isJsonString(record.message)
				? record.message
				: "unknown failure",
			...(isJsonNumber(record.status) ? { status: record.status } : undefined),
			...(retryAfterMs !== undefined ? { retryAfterMs } : undefined),
		});
	}
	if (record.success !== true) {
		contractError(
			"create-db JSON mode emitted a document with no boolean `success` field",
		);
	}

	const claimUrl = requireRecordString(record, "claimUrl");
	const deletionDate = requireRecordString(record, "deletionDate");
	const region = requireRecordString(record, "region");
	const name = requireRecordString(record, "name");
	const projectId = requireRecordString(record, "projectId");
	if (!("connectionString" in record)) {
		contractError(
			"create-db JSON mode is missing the field `connectionString`",
		);
	}
	const connectionString = record.connectionString;
	if (connectionString !== null && !isJsonString(connectionString)) {
		contractError("create-db `connectionString` is neither a string nor null");
	}

	return finishResult(
		{
			connectionString: isJsonString(connectionString)
				? connectionString
				: null,
			claimUrl,
			deletionDate,
			region,
			name,
			projectId,
		},
		"json",
	);
}
