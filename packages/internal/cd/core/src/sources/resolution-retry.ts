import { toJson } from "@bufbuild/protobuf";
import type { JsonValue } from "@hobo/core";
import {
	ArtifactRefSchema,
	type DiscoveredArtifactRecord,
	DiscoveredArtifactRecordSchema,
	type ReasonRecord,
} from "../_generated/cd_pb.js";
import { checkResolutionPendingMeta } from "../_generated/cue/resolution/parse.js";
import {
	checkDiscoveredArtifactRecord,
	checkSourceLocator,
} from "../_generated/cue/unnamed/parse.js";
import { jitterFraction } from "./backoff.js";
import { canonical, sha256Digest, sha256Hex } from "./json.js";
import { retryAfterMs } from "./reasons.js";

const RETRY_DELAYS_MS = [5000, 15000, 60000, 300000, 900000] as const;
export type PendingResolution = Readonly<{
	candidateId: string;
	record: DiscoveredArtifactRecord;
	attempt: number;
	nextAttemptAtMs: number;
}>;

export function safeCandidate(record: DiscoveredArtifactRecord) {
	const ref = record.artifact;
	return (
		!!ref &&
		(!ref.mediaType ||
			/^[A-Za-z0-9.+_-]+\/[A-Za-z0-9.+_-]+$/u.test(ref.mediaType)) &&
		checkDiscoveredArtifactRecord(
			toJson(DiscoveredArtifactRecordSchema, record),
		).ok &&
		[ref.coordinate, ref.name, record.version].every(
			(value) =>
				checkSourceLocator(value).ok && !/[?#&]|:\/\/[^/]*@/u.test(value),
		)
	);
}

export function pinnedId(
	tenant: string,
	definition: string,
	record: DiscoveredArtifactRecord,
) {
	return sha256Digest(
		canonical([
			tenant,
			definition,
			record.source,
			record.subscription,
			record.version,
			record.commit,
			record.artifact ? toJson(ArtifactRefSchema, record.artifact) : null,
		]),
	);
}

export function retryDue(item: PendingResolution, now: number) {
	return item.attempt < RETRY_DELAYS_MS.length && item.nextAttemptAtMs <= now;
}

export function deferResolution(
	candidateId: string,
	record: DiscoveredArtifactRecord,
	reasons: readonly ReasonRecord[],
	now: number,
	jitter: boolean,
	previous?: PendingResolution,
): PendingResolution {
	const attempt = previous
		? Math.min(previous.attempt + 1, RETRY_DELAYS_MS.length)
		: 0;
	const delay = RETRY_DELAYS_MS[attempt];
	const factor = jitter ? 1 + 0.1 * jitterFraction(candidateId, attempt) : 1;
	const nextAttemptAtMs =
		delay === undefined
			? 0
			: now + Math.max(Math.round(delay * factor), retryAfterMs(reasons) ?? 0);
	return { candidateId, record, attempt, nextAttemptAtMs };
}

export function pendingMeta(
	item: PendingResolution,
	seq: number,
	cursor: string,
	decisionId: string,
	operator: boolean,
) {
	const { candidateId, attempt, nextAttemptAtMs } = item;
	const meta = {
		idempotencyKey: `pending:${sha256Hex(canonical([candidateId, seq]))}`,
		candidateId,
		attempt,
		nextAttemptAtMs,
		cursor,
		decisionId,
		operator,
		code: "SOURCE_PENDING",
	};
	if (!checkResolutionPendingMeta(meta).ok)
		throw new Error("Invalid pending resolution checkpoint");
	return meta;
}

export function decodePending(
	meta: JsonValue | undefined,
	record: DiscoveredArtifactRecord,
	candidateId: string,
): PendingResolution | undefined {
	const parsed = checkResolutionPendingMeta(meta);
	if (!parsed.ok || !safeCandidate(record)) return undefined;
	const { attempt, nextAttemptAtMs } = parsed.value;
	if (
		parsed.value.candidateId !== candidateId ||
		(attempt === RETRY_DELAYS_MS.length) !== (nextAttemptAtMs === 0)
	)
		return undefined;
	return { candidateId, attempt, nextAttemptAtMs, record };
}
