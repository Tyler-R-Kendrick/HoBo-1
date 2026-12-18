import {
	fromJson,
	type JsonObject,
	type JsonValue,
	toJson,
} from "@bufbuild/protobuf";
import type { EventEnvelope } from "@hobo/core";
import {
	type EvidenceObservationRecord,
	EvidenceObservationRecordSchema,
	type VerificationResultRecord,
	VerificationResultRecordSchema,
} from "../_generated/cd_pb.js";
import { CD_EVENTS } from "../events.js";
import type {
	CampId,
	FreightId,
	RolloutId,
	SetId,
	VerificationDeployment,
	VerificationId,
} from "../ports.js";
import { isJsonObject, isJsonString, jsonOf } from "./json.js";
import {
	decodeVerificationSpec,
	type ParsedVerificationSpec,
	parseVerificationSpec,
} from "./spec.js";

export type VerificationState = Readonly<{
	id: VerificationId;
	freightId: FreightId;
	campId: CampId;
	cohortAware: boolean;
	deployment?: VerificationDeployment;
	spec: ParsedVerificationSpec | undefined;
	startedAtMs: number;
	evidence: readonly EvidenceObservationRecord[];
	result: VerificationResultRecord | undefined;
	seq: number;
}>;

function text(value: JsonValue | undefined): string {
	return isJsonString(value) ? value : "";
}

export function startedBody(
	input: Readonly<{
		id: VerificationId;
		freightId: FreightId;
		campId: CampId;
		cohortAware: boolean;
		deployment?: VerificationDeployment;
		startedAtMs: number;
		spec: JsonValue;
	}>,
): JsonObject {
	return {
		verificationId: input.id,
		freightId: input.freightId,
		campId: input.campId,
		cohortAware: input.cohortAware,
		...(input.deployment && { deployment: input.deployment }),
		startedAt: new Date(input.startedAtMs).toISOString(),
		spec: input.spec,
	};
}

export function evidenceBody(record: EvidenceObservationRecord): JsonValue {
	return toJson(EvidenceObservationRecordSchema, record);
}

export function resultBody(record: VerificationResultRecord): JsonValue {
	return toJson(VerificationResultRecordSchema, record);
}

function decodeStarted<D>(
	body: D,
): Omit<VerificationState, "evidence" | "result" | "seq"> | undefined {
	const data = jsonOf(body);
	if (!isJsonObject(data)) return undefined;
	const startedAtMs = Date.parse(text(data.startedAt));
	if (!Number.isFinite(startedAtMs)) return undefined;
	let spec: ParsedVerificationSpec | undefined;
	try {
		const parsed = isJsonObject(data.spec)
			? parseVerificationSpec(decodeVerificationSpec(data.spec))
			: undefined;
		spec = parsed?.ok ? parsed.value : undefined;
	} catch {
		spec = undefined;
	}
	const rolloutId = isJsonObject(data.deployment)
		? text(data.deployment.rolloutId)
		: "";
	const setId = isJsonObject(data.deployment)
		? text(data.deployment.setId)
		: "";
	return {
		id: text(data.verificationId) as VerificationId,
		freightId: text(data.freightId) as FreightId,
		campId: text(data.campId) as CampId,
		cohortAware: data.cohortAware === true,
		...(rolloutId &&
			setId && {
				deployment: {
					rolloutId: rolloutId as RolloutId,
					setId: setId as SetId,
				},
			}),
		spec,
		startedAtMs,
	};
}

function decodeRecord<T>(decode: () => T): T | undefined {
	try {
		return decode();
	} catch {
		return undefined;
	}
}

export function foldVerification(
	events: Iterable<EventEnvelope>,
): VerificationState | undefined {
	let state: VerificationState | undefined;
	for (const event of events) {
		if (event.type === CD_EVENTS.VerificationStarted) {
			const started = decodeStarted(event.data);
			if (started)
				state = { ...started, evidence: [], result: undefined, seq: event.seq };
			continue;
		}
		if (!state) continue;
		const json = jsonOf(event.data);
		if (
			event.type === CD_EVENTS.RolloutEvidenceObserved &&
			isJsonObject(json)
		) {
			const record = decodeRecord(() =>
				fromJson(EvidenceObservationRecordSchema, json),
			);
			state = {
				...state,
				evidence: record ? [...state.evidence, record] : state.evidence,
				seq: event.seq,
			};
		} else if (
			event.type === CD_EVENTS.VerificationCompleted &&
			isJsonObject(json)
		) {
			const record = decodeRecord(() =>
				fromJson(VerificationResultRecordSchema, json),
			);
			state = { ...state, result: record ?? state.result, seq: event.seq };
		} else {
			state = { ...state, seq: event.seq };
		}
	}
	return state;
}
