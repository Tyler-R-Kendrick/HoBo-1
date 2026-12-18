import type { CampId, PromotionId } from "../ports.js";
import { canonicalJson, sha256Hex } from "./journal.js";

export const DRIVER_ONLY_PREFIX = "hobo.cd/driver-only:";
function short(parts: Readonly<Record<string, string>>): string {
	return sha256Hex(canonicalJson(parts)).slice(0, 24);
}

export function promotionIdFor(
	tenant: string,
	idempotencyKey: string,
): PromotionId {
	return `promo_${short({ tenant, key: idempotencyKey })}` as PromotionId;
}

export function rollbackIdFor(
	tenant: string,
	idempotencyKey: string,
): PromotionId {
	return `rollback_${short({ tenant, key: idempotencyKey })}` as PromotionId;
}

export function previewPromotionIdFor(
	tenant: string,
	idempotencyKey: string,
): PromotionId {
	return `preview_${short({ tenant, key: idempotencyKey })}` as PromotionId;
}

export const PREVIEW_CAMP_SEPARATOR = "--pv-" as const;

export function previewCampIdFor(
	tenant: string,
	sourceCampId: string,
	idempotencyKey: string,
): CampId {
	if (/^pr-v1:sha256:[a-f0-9]{64}$/u.test(idempotencyKey))
		return `${sourceCampId + PREVIEW_CAMP_SEPARATOR}pr-${idempotencyKey.slice(13, 45)}` as CampId;
	return `${sourceCampId}${PREVIEW_CAMP_SEPARATOR}${short({ tenant, sourceCampId, key: idempotencyKey }).slice(0, 10)}` as CampId;
}

export function previewSourceOf(campId: string): CampId | undefined {
	const at = campId.lastIndexOf(PREVIEW_CAMP_SEPARATOR);
	if (at <= 0) return undefined;
	return campId.slice(0, at) as CampId;
}
