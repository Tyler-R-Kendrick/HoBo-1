import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { EnrollmentState, type ReconcilerRecord } from "../_generated/cd_pb.js";
import { checkEntry } from "../_generated/cue/release/parse.js";
import { encodeBase64, parseDigest } from "../artifacts/digest.js";
import type { ReleaseRetention } from "../artifacts/release-retention.js";
import type { ReleaseDecision } from "../authz/release.js";
import type { CdContext, Digest } from "../ports.js";
import { asCamp } from "../rollout/journal.js";
import { verifiedBlob } from "./frames.js";
import type { DeliveryFeedDeps } from "./handler.js";
import { isNumber, text, type WireObject } from "./json.js";

export const RELEASE_CHUNK_BYTES = 256 * 1024;
export const RELEASE_FILE_BYTES = 64 * 1024 * 1024;
export type ReleaseFile = Readonly<{
	path: string;
	digest: Digest;
	size: number;
}>;
export type ReleaseRange = ReleaseFile &
	Readonly<{
		tenant: string;
		campId: string;
		setId: string;
		releaseId: Digest;
		offset: number;
		length: number;
	}>;
export type ReleaseContentRequest = ReleaseRange &
	Readonly<{
		reconcilerId: string;
		keyThumbprint: string;
		freightId: string;
	}>;
export type ReleaseContentGrant = Readonly<{
	decision: ReleaseDecision;
	retention: Pick<ReleaseRetention, "digests">;
	planDigest: Digest;
	expiresAt: number;
	files: readonly ReleaseFile[];
}>;
export interface ReleaseContentAuthority {
	authorize(
		scope: ReleaseContentRequest,
		ctx: CdContext,
	): Promise<ReleaseContentGrant | undefined>;
	consume(scope: ReleaseContentRequest, ctx: CdContext): Promise<boolean>;
	readRange?(
		scope: ReleaseContentRequest,
		ctx: CdContext,
	): Promise<Uint8Array | undefined>;
}

function range(body: WireObject) {
	const campId = text(body.campId),
		setId = text(body.setId),
		path = text(body.path);
	const releaseId = parseDigest(text(body.releaseId) ?? ""),
		digest = parseDigest(text(body.digest) ?? "");
	const { size, offset, length } = body;
	if (
		!campId ||
		!setId ||
		campId.length > 256 ||
		setId.length > 256 ||
		!releaseId ||
		!digest ||
		!path ||
		!checkEntry(path).ok ||
		!isNumber(size) ||
		!isNumber(offset) ||
		!isNumber(length) ||
		![size, offset, length].every(
			(value) => Number.isSafeInteger(value) && value >= 0,
		) ||
		size > RELEASE_FILE_BYTES ||
		length > RELEASE_CHUNK_BYTES ||
		offset + length > size ||
		(!length && size !== 0)
	)
		return;
	return { campId, setId, releaseId, path, digest, size, offset, length };
}

export function createReleaseContentRoute(host: DeliveryFeedDeps) {
	const key = randomBytes(32);
	return async (
		record: ReconcilerRecord,
		body: WireObject,
		issue: boolean,
		signal: AbortSignal,
	): Promise<WireObject | undefined> => {
		const authority = host.releaseContent;
		const request = range(body);
		if (
			!authority ||
			!request ||
			!host.tenant ||
			body.tenant !== host.tenant ||
			signal.aborted ||
			record.enrollment !== EnrollmentState.ACCEPTED ||
			!record.keyThumbprint ||
			!record.campIds.includes(request.campId) ||
			Object.keys(body).length !== (issue ? 9 : 11)
		)
			return;
		const camp = asCamp(request.campId);
		const set = await host.desired.current(camp);
		if (
			!set ||
			set.setId !== request.setId ||
			set.tenant !== host.tenant ||
			set.campId !== camp ||
			!set.freightId
		)
			return;
		const scope = Object.freeze({
			...request,
			tenant: host.tenant,
			reconcilerId: record.reconcilerId,
			keyThumbprint: record.keyThumbprint,
			freightId: set.freightId,
		});
		const context: CdContext = {
			tenant: host.tenant,
			principal: { kind: "agent", id: record.reconcilerId },
			now: host.now,
			signal,
		};

		async function current() {
			const grant = await authority?.authorize(scope, context);
			if (
				grant?.decision.allowed !== true ||
				grant.decision.reason !== "AUTHORIZED" ||
				!parseDigest(grant.planDigest) ||
				!parseDigest(grant.decision.decisionId) ||
				!Number.isSafeInteger(host.now()) ||
				!Number.isSafeInteger(grant.expiresAt) ||
				host.now() >= grant.expiresAt ||
				!grant.retention.digests.includes(scope.digest) ||
				!grant.files.some(
					(file) =>
						file.path === scope.path &&
						file.digest === scope.digest &&
						file.size === scope.size,
				)
			)
				return;
			if (!(await host.enrollment.active?.(record, scope.campId))) return;
			const latest = await host.desired.current(camp);
			if (
				signal.aborted ||
				latest?.tenant !== scope.tenant ||
				latest.campId !== scope.campId ||
				latest.setId !== scope.setId ||
				latest.freightId !== scope.freightId
			)
				return;
			return grant;
		}
		const grant = await current();
		if (!grant) return;
		const expiresAt = issue
			? Math.min(grant.expiresAt, host.now() + 30000)
			: body.expiresAt;
		if (
			!isNumber(expiresAt) ||
			!Number.isSafeInteger(expiresAt) ||
			expiresAt > grant.expiresAt ||
			host.now() >= expiresAt
		)
			return;
		const code = createHmac("sha256", key)
			.update(
				JSON.stringify([
					"hobo.release-content/v1",
					scope,
					grant.planDigest,
					expiresAt,
				]),
			)
			.digest();
		if (issue) return { capability: code.toString("hex"), expiresAt };
		const supplied = text(body.capability);
		if (
			!supplied ||
			!/^[0-9a-f]{64}$/u.test(supplied) ||
			!timingSafeEqual(Buffer.from(supplied, "hex"), code)
		)
			return;
		if (!(await authority.consume(scope, context))) return;
		const bytes = authority.readRange
			? await authority.readRange(scope, context)
			: await stored();
		async function stored() {
			const blob = await verifiedBlob(host.artifacts, scope.digest);
			if (blob instanceof Uint8Array && blob.byteLength === scope.size)
				return blob.subarray(scope.offset, scope.offset + scope.length);
			return;
		}
		if (!bytes || bytes.byteLength !== scope.length) return;
		const live = await current();
		if (
			!live ||
			live.planDigest !== grant.planDigest ||
			host.now() >= live.expiresAt ||
			host.now() >= expiresAt
		)
			return;
		return { offset: scope.offset, content: encodeBase64(bytes) };
	};
}
