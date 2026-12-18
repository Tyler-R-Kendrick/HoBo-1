import {
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
} from "./json.js";

export const DELIVERY_RECONCILER_MODES = [
	"conductor",
	"agent",
	"publisher",
] as const;
export type DeliveryReconcilerMode = (typeof DELIVERY_RECONCILER_MODES)[number];

export interface DeliveryPublisher {
	readonly target: string;
	readonly repository?: string;
}

export interface DeliveryPolicy {
	readonly reconcilerMode: DeliveryReconcilerMode;
	readonly publisher?: DeliveryPublisher;
	readonly syncMode: "auto" | "manual";
	readonly prune: boolean;
}

export class DeliveryPolicyError extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.name = "DeliveryPolicyError";
		this.code = code;
	}
}

const DELIVERY_POLICY_FIELDS = [
	"reconcilerMode",
	"reconciler_mode",
	"syncMode",
	"sync_mode",
	"prune",
	"publisher",
];

function deliveryRecord(input: JsonValue | undefined): JsonObject {
	if (input === null || !isJsonObject(input) || Array.isArray(input)) {
		throw new DeliveryPolicyError(
			"invalid-delivery-policy",
			"invalid-delivery-policy: expected an object",
		);
	}
	return input;
}

function nonEmptyString(value: JsonValue | undefined): string | undefined {
	return isJsonString(value) && value.length > 0 ? value : undefined;
}

function parseDeliveryPublisher(
	value: JsonValue | undefined,
): DeliveryPublisher | undefined {
	if (value === undefined || value === null) return undefined;
	const raw = deliveryRecord(value);
	const target = nonEmptyString(raw.target);
	if (target === undefined) {
		throw new DeliveryPolicyError(
			"publisher-required",
			"publisher-required: publisher.target must name a cd-gitops publisher (argo-cd | flux)",
		);
	}
	const repository = nonEmptyString(raw.repository);
	return {
		target,
		...(repository !== undefined ? { repository } : undefined),
	};
}

export function parseDeliveryPolicy(
	input: JsonValue | undefined,
): DeliveryPolicy {
	const raw = deliveryRecord(input);
	for (const key of Object.keys(raw)) {
		if (!DELIVERY_POLICY_FIELDS.includes(key))
			throw new DeliveryPolicyError(
				"invalid-delivery-policy",
				`invalid-delivery-policy: unknown field ${key}`,
			);
	}
	const syncMode = raw.syncMode ?? raw.sync_mode ?? "manual";
	if (syncMode !== "auto" && syncMode !== "manual") {
		throw new DeliveryPolicyError(
			"invalid-sync-mode",
			`invalid-sync-mode: ${syncMode} is not auto|manual`,
		);
	}
	const mode = raw.reconcilerMode ?? raw.reconciler_mode;
	const reconcilerMode = DELIVERY_RECONCILER_MODES.find(
		(value) => value === mode,
	);
	if (!reconcilerMode)
		throw new DeliveryPolicyError(
			"invalid-reconciler-mode",
			`invalid-reconciler-mode: expected ${DELIVERY_RECONCILER_MODES.join("|")}`,
		);
	const publisher = parseDeliveryPublisher(raw.publisher);
	if (reconcilerMode === "publisher" && !publisher) {
		throw new DeliveryPolicyError(
			"publisher-required",
			"publisher-required: reconcilerMode publisher needs publisher.target",
		);
	}
	if (reconcilerMode !== "publisher" && publisher) {
		throw new DeliveryPolicyError(
			"publisher-mode-mismatch",
			`publisher-mode-mismatch: a publisher is only valid with reconcilerMode publisher, not ${reconcilerMode}`,
		);
	}
	return {
		reconcilerMode,
		...(publisher && { publisher }),
		syncMode,
		prune: raw.prune === true,
	};
}
