import { fromJsonString, isMessage, toJson } from "@bufbuild/protobuf";
import { parseBudgetPolicyDocumentJson } from "@hobo/core";
import {
	containsProviderCredential,
	EMBEDDED_ACCESS_CREDENTIAL,
} from "@hobo/secrets-locators/credential-patterns";
import {
	type ReleaseRecord,
	ReleaseRecordSchema,
} from "../_generated/cd_pb.js";
import {
	checkReleaseRecord,
	type ParsedReleaseId,
	parseReleaseId,
} from "../_generated/cue/release/parse.js";
import { sha256Digest } from "../artifacts/digest.js";
import type { Outcome } from "../ports.js";
import { canonicalJson } from "./canonical.js";
import { FREIGHT_REASON, refuse } from "./reasons.js";

const PREFIX = "hobo.release.v1\n";
const MAX_BYTES = 262_144;
const decoder = new TextDecoder("utf-8", { fatal: true });
const jwt = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/u;

function invalid(message: string) {
	return refuse(
		FREIGHT_REASON.releaseInvalid,
		message,
		"submit a release v1 document with distinct, pinned members",
		"release",
	);
}

function readDocument(input: string | Uint8Array | ReleaseRecord) {
	if (isMessage(input, ReleaseRecordSchema)) {
		if (
			input.$unknown?.length ||
			input.members.some(
				(member) =>
					member.$unknown?.length ||
					(member.subject.case === "revision" &&
						member.subject.value.$unknown?.length),
			)
		)
			return;
		return toJson(ReleaseRecordSchema, input);
	}
	if (input instanceof Uint8Array) {
		if (input.byteLength > MAX_BYTES) return;
		return parseBudgetPolicyDocumentJson(decoder.decode(input));
	}
	return parseBudgetPolicyDocumentJson(input);
}

export function parseRelease(
	input: string | Uint8Array | ReleaseRecord,
): Outcome<ReleaseRecord> {
	try {
		const parsed = checkReleaseRecord(readDocument(input));
		if (!parsed.ok) return invalid("invalid release v1 fields or subject");
		const wire = JSON.stringify(parsed.value);
		if (
			containsProviderCredential(wire) ||
			EMBEDDED_ACCESS_CREDENTIAL.test(wire) ||
			jwt.test(wire)
		) {
			return refuse(
				FREIGHT_REASON.secretInRecord,
				"release contains credential material",
				"remove credentials from the identity and rotate any exposed value",
				"release",
			);
		}
		const record = fromJsonString(ReleaseRecordSchema, wire);
		const keys = new Set(record.members.map((member) => member.key));
		if (keys.size !== record.members.length)
			return invalid("duplicate release member key");
		record.members.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
		return { ok: true, value: record };
	} catch {
		return invalid("unreadable release v1 document");
	}
}

export function releaseId(release: ReleaseRecord): ParsedReleaseId {
	const result = parseRelease(release);
	if (!result.ok) throw new TypeError(result.reasons[0]?.code);
	const wire = canonicalJson(toJson(ReleaseRecordSchema, result.value));
	return parseReleaseId(sha256Digest(new TextEncoder().encode(PREFIX + wire)));
}
