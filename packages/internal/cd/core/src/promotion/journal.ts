import { fromJson, type Message, toJson } from "@bufbuild/protobuf";
import type { GenMessage } from "@bufbuild/protobuf/codegenv2";
import type {
	DurableEventStore,
	EventEnvelope,
	JsonObject,
	JsonValue,
	PrincipalRef,
} from "@hobo/core";
import type { Digest, TelemetrySink } from "../ports.js";
import { streamRevision } from "../posture/journal.js";
import {
	canonicalJson,
	isJsonObject,
	isNumber,
	isText,
	sortDeep,
	toJsonValue,
} from "../sets/json.js";
import { sha256Hex } from "../sources/json.js";
import { emitMetrics } from "../telemetry/advisory.js";

export {
	canonicalJson,
	isJsonObject,
	isNumber,
	isText,
	sha256Hex,
	sortDeep,
	toJsonValue,
};

export type Mutable<T> = { -readonly [K in keyof T]: T[K] };

export function digestOf<T>(value: T): Digest {
	return `sha256:${sha256Hex(canonicalJson(value))}`;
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
	const json = toJsonValue(data);
	if (!isJsonObject(json)) return undefined;
	try {
		return fromJson(schema, json, { ignoreUnknownFields: true });
	} catch {
		return undefined;
	}
}

export function principalName(principal: PrincipalRef): string {
	return `${principal.kind}:${principal.id}`;
}

export function iso(ms: number): string {
	return new Date(ms).toISOString();
}

export function msOf(instant: string): number | undefined {
	if (instant === "") return undefined;
	const ms = Date.parse(instant);
	return Number.isNaN(ms) ? undefined : ms;
}

export async function readStream(
	store: DurableEventStore,
	streamId: string,
): Promise<EventEnvelope[]> {
	const events: EventEnvelope[] = [];
	for await (const event of store.read(streamId)) events.push(event);
	return events;
}

export type AppendEvents = Readonly<{
	store: DurableEventStore;
	streamId: string;
	events: readonly Readonly<{
		type: string;
		data: JsonValue;
		idempotencyKey: string;
		meta?: JsonObject;
	}>[];
	tenant: string;
	actor: PrincipalRef;
}>;

export async function appendAll(
	input: AppendEvents,
): Promise<readonly EventEnvelope[] | undefined> {
	for (let attempt = 0; attempt < 2; attempt += 1) {
		const expectedSeq = await streamRevision(input.store, input.streamId);
		try {
			const result = await input.store.append(
				input.streamId,
				input.events.map((event) => ({
					type: event.type,
					data: event.data,
					meta: { ...event.meta, idempotencyKey: event.idempotencyKey },
				})),
				{ expectedSeq, actor: input.actor, tenant: input.tenant },
			);
			return [...result.deduped, ...result.appended];
		} catch {}
	}
	return undefined;
}

export type AppendOne = Readonly<{
	store: DurableEventStore;
	streamId: string;
	type: string;
	data: JsonValue;
	idempotencyKey: string;
	meta?: JsonObject;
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
						meta: { ...input.meta, idempotencyKey: input.idempotencyKey },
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

export async function emitMetric(
	sink: TelemetrySink,
	point: Readonly<{
		name: string;
		atMs: number;
		attributes: Readonly<Record<string, string>>;
		value?: number;
		unit?: string;
		kind?: "counter" | "histogram" | "gauge";
	}>,
): Promise<void> {
	await emitMetrics(sink, [
		{
			name: point.name,
			kind: point.kind ?? "counter",
			value: point.value ?? 1,
			unit: point.unit ?? "{event}",
			atMs: point.atMs,
			attributes: point.attributes,
		},
	]);
}
