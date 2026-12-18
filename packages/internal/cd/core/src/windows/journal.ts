import { createHash } from "node:crypto";
import {
	fromJson,
	type JsonObject,
	type JsonValue,
	type Message,
	toJson,
} from "@bufbuild/protobuf";
import type { GenMessage } from "@bufbuild/protobuf/codegenv2";
import type {
	DurableEventStore,
	EventEnvelope,
	PrincipalRef,
} from "@hobo/core";
import { canonicalJson } from "../freight/canonical.js";
import type { Digest, TelemetrySink } from "../ports.js";
import { streamRevision } from "../posture/journal.js";
import { emitMetrics } from "../telemetry/advisory.js";

export { canonicalJson, streamRevision };

const tagOf = Object.prototype.toString;

export function isJsonObject<T>(value: T): value is T & JsonObject {
	return tagOf.call(value) === "[object Object]";
}

export function isJsonString<T>(value: T): value is T & string {
	return tagOf.call(value) === "[object String]";
}

export function jsonOf<T>(data: T): JsonValue | undefined {
	if (data === undefined) return undefined;
	try {
		const parsed: JsonValue = JSON.parse(JSON.stringify(data));
		return parsed;
	} catch {
		return undefined;
	}
}

export function body<T extends Message>(
	schema: GenMessage<T>,
	record: T,
): JsonValue {
	return toJson(schema, record);
}

export function decode<T extends Message, D>(
	schema: GenMessage<T>,
	data: D,
): T | undefined {
	const json = jsonOf(data);
	if (!isJsonObject(json)) return undefined;
	try {
		return fromJson(schema, json, { ignoreUnknownFields: true });
	} catch {
		return undefined;
	}
}

export function digestOf(value: JsonValue): Digest {
	return `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;
}

export function principalName(principal: PrincipalRef): string {
	return `${principal.kind}:${principal.id}`;
}

export function iso(ms: number): string {
	return new Date(ms).toISOString();
}

export type AppendOne = Readonly<{
	store: DurableEventStore;
	streamId: string;
	type: string;
	data: JsonValue;
	idempotencyKey: string;
	tenant: string;
	actor: PrincipalRef;
}>;

export async function appendOnce(
	input: AppendOne,
): Promise<EventEnvelope | undefined> {
	for (let attempt = 0; attempt < 2; attempt += 1) {
		const expectedSeq = await streamRevision(input.store, input.streamId);
		try {
			const result = await input.store.append(
				input.streamId,
				[
					{
						type: input.type,
						data: input.data,
						meta: { idempotencyKey: input.idempotencyKey },
					},
				],
				{ expectedSeq, actor: input.actor, tenant: input.tenant },
			);
			const event = result.appended[0] ?? result.deduped[0];
			if (event) return event;
		} catch {}
	}
	return undefined;
}

export async function emitCounter(
	sink: TelemetrySink | undefined,
	point: Readonly<{
		name: string;
		atMs: number;
		attributes: Readonly<Record<string, string>>;
		value?: number;
		unit?: string;
	}>,
): Promise<void> {
	await emitMetrics(sink, [
		{
			name: point.name,
			kind: "counter",
			value: point.value ?? 1,
			unit: point.unit ?? "{event}",
			atMs: point.atMs,
			attributes: point.attributes,
		},
	]);
}
