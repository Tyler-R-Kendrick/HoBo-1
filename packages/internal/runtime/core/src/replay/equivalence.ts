import assert from "node:assert/strict";
import crypto from "node:crypto";
import { must, mustGet } from "@hobo/core/total-access";
import {
	cloneAsJson,
	isJsonObject,
	type JsonObject,
	type JsonValue,
} from "../json.js";
import {
	type WorkflowRunId,
	type WorkflowSeed,
	workflowRunId,
	workflowSeed,
} from "../workflow-identity.js";
import { isNonEmptyPrimitiveString } from "../workflow-value.js";
import { compareCanonicalStrings } from "./canonicalization.js";
import { createDeterministicContext } from "./context.js";
import { ReplayDivergenceError } from "./divergence.js";
import type {
	EventEnvelope,
	FoldFn,
	ReplayMode,
	ReplayReport,
	SeqVector,
	UpcastFn,
} from "./types.js";

export interface AssertReplayEqualsLiveInput<S> {
	events: EventEnvelope[];
	fold: FoldFn<S>;
	initialState: S;
	upcast?: UpcastFn;
	targetSeq?: SeqVector;
	seed?: WorkflowSeed;
	normalize?: (value: JsonValue) => JsonValue;
	runId?: WorkflowRunId;
}

const LIVE_REPLAY_SEED = workflowSeed("hobo-replay-live");
const FOLD_PROOF_RUN_ID = workflowRunId("fold-proof");

export function assertReplayEqualsLive<S>({
	events,
	fold,
	initialState,
	upcast = (event) => event,
	targetSeq,
	seed = LIVE_REPLAY_SEED,
	normalize,
	runId = FOLD_PROOF_RUN_ID,
}: AssertReplayEqualsLiveInput<S>): ReplayReport {
	const capturedEvents = events.map((event) => clone(event));
	const defaultTarget = seqVector(capturedEvents);
	const requestedTarget = targetSeq === undefined ? defaultTarget : targetSeq;
	const capturedTarget = Object.fromEntries(
		Object.getOwnPropertyNames(requestedTarget).map((streamId) => {
			if (!isNonEmptyPrimitiveString(streamId))
				throw new TypeError("target stream must be a non-empty string");
			const sequence = must(
				requestedTarget[streamId],
				`target sequence for ${streamId}`,
			);
			if (!Number.isSafeInteger(sequence) || sequence < 0)
				throw new RangeError(
					"target sequence must be a non-negative safe integer",
				);
			return [streamId, sequence];
		}),
	);
	const eventSlice = capturedEvents.filter((event) =>
		isAtOrBefore(event, capturedTarget),
	);
	const replayEvents = [...eventSlice].sort((left, right) =>
		compareCanonicalEventOrder(left, right),
	);

	const liveState = runFold({
		events: eventSlice,
		fold,
		initialState,
		upcast,
		seed,
		mode: "live",
		ambientNow: 1_900_000_000_000,
		ambientRandom: 0.111111111,
	});

	const replayState = runFold({
		events: replayEvents,
		fold,
		initialState,
		upcast,
		seed,
		mode: "replay",
		ambientNow: 2_000_000_000_000,
		ambientRandom: 0.999999999,
	});

	const normalizeState = normalize ?? stableValue;
	const normalizedLive = normalizeState(cloneAsJson(liveState));
	const normalizedReplay = normalizeState(cloneAsJson(replayState));

	try {
		assert.deepEqual(normalizedLive, normalizedReplay);
	} catch {
		throw new ReplayDivergenceError({
			runId,
			liveState: normalizedLive,
			replayState: normalizedReplay,
			liveOrder: eventSlice.map(eventKey),
			replayOrder: replayEvents.map(eventKey),
		});
	}

	return Object.freeze({
		runId,
		seqVector: toSeqVectorEntries(capturedTarget),
		readSetHash: hashReadSet(capturedEvents),
		stateDigest: crypto
			.createHash("sha256")
			.update(stableStringify(normalizedReplay))
			.digest("hex"),
		mode: "replay",
		seed,
	});
}

export interface RunFoldInput<S> {
	events: EventEnvelope[];
	fold: FoldFn<S>;
	initialState: S;
	upcast: UpcastFn;
	seed: string;
	mode: ReplayMode;
	ambientNow: number;
	ambientRandom: number;
}

export function runFold<S>({
	events,
	fold,
	initialState,
	upcast,
	seed,
	mode,
	ambientNow,
	ambientRandom,
}: RunFoldInput<S>): S {
	return withAmbientNondeterminism(
		{ now: ambientNow, random: ambientRandom },
		() => {
			let state = clone(initialState);

			for (const event of events) {
				const context = createDeterministicContext({
					seed,
					mode,
					eventKey: eventKey(event),
				});
				const lifted = upcast(clone(event), context);
				state = fold(state, lifted, context);
			}

			return state;
		},
	);
}

export function seqVector(events: EventEnvelope[]): SeqVector {
	const positions = new Map<string, number>();
	for (const event of events) {
		if (!isNonEmptyPrimitiveString(event.streamId))
			throw new TypeError("event stream must be a non-empty string");
		if (!Number.isSafeInteger(event.seq) || event.seq < 0)
			throw new RangeError(
				"event sequence must be a non-negative safe integer",
			);
		positions.set(
			event.streamId,
			Math.max(positions.get(event.streamId) ?? 0, event.seq),
		);
	}
	return stableObject(Object.fromEntries(positions));
}

export function hashReadSet(events: EventEnvelope[]): string {
	const streams = [
		...new Set(
			events.map((event) => {
				if (!isNonEmptyPrimitiveString(event.streamId))
					throw new TypeError("event stream must be a non-empty string");
				return event.streamId;
			}),
		),
	].sort();
	return crypto
		.createHash("sha256")
		.update(JSON.stringify(streams))
		.digest("hex");
}

export function interleaveStreams(
	streams: Record<string, EventEnvelope[]>,
	seed: string,
): EventEnvelope[] {
	const queues = new Map(
		Object.entries(streams).map(([streamId, events]) => [
			streamId,
			[...events].sort((left, right) => left.seq - right.seq),
		]),
	);
	const interleaved: EventEnvelope[] = [];

	while ([...queues.values()].some((events) => events.length > 0)) {
		const availableStreams = [...queues.entries()]
			.filter(([, events]) => events.length > 0)
			.map(([streamId]) => streamId)
			.sort();
		const index = Math.floor(
			seededUnit(`${seed}:${interleaved.length}`) * availableStreams.length,
		);
		const streamId = availableStreams[index];
		if (streamId === undefined) {
			throw new Error("interleaveStreams selected an unavailable stream");
		}
		interleaved.push(must(mustGet(queues, streamId, "queues").shift()));
	}

	return interleaved;
}

export function compareCanonicalEventOrder(
	left: EventEnvelope,
	right: EventEnvelope,
): number {
	return (
		compareCanonicalStrings(left.streamId, right.streamId) ||
		left.seq - right.seq ||
		compareCanonicalStrings(String(left.type), String(right.type)) ||
		compareCanonicalStrings(String(left.id), String(right.id))
	);
}

export function stableValue(value: JsonValue): JsonValue {
	if (value instanceof Map) {
		return [...value.entries()]
			.map(([key, entry]) => [stableValue(key), stableValue(entry)])
			.sort(
				([leftKey, leftValue], [rightKey, rightValue]) =>
					compareCanonicalStrings(
						stableStringify(leftKey ?? null),
						stableStringify(rightKey ?? null),
					) ||
					compareCanonicalStrings(
						stableStringify(leftValue ?? null),
						stableStringify(rightValue ?? null),
					),
			);
	}

	if (value instanceof Set) {
		return [...value]
			.map((entry) => stableValue(entry))
			.sort((left, right) =>
				compareCanonicalStrings(
					stableStringify(left ?? null),
					stableStringify(right ?? null),
				),
			);
	}

	if (Array.isArray(value)) {
		return value.map((entry) => stableValue(entry));
	}

	if (value && isJsonObject(value)) {
		return stableObject(
			Object.fromEntries(
				Object.entries(value).map(([key, entry]) => [
					key,
					stableValue(entry ?? null),
				]),
			),
		);
	}

	return value;
}

export function stableStringify(value: JsonValue): string {
	return JSON.stringify(stableValue(value));
}

function isAtOrBefore(event: EventEnvelope, targetSeq: SeqVector): boolean {
	const limit = Object.hasOwn(targetSeq, event.streamId)
		? targetSeq[event.streamId]
		: undefined;
	return event.seq <= (limit ?? 0);
}

export function eventKey(event: EventEnvelope): string {
	return `${event.streamId}:${event.seq}:${event.id ?? event.type}`;
}

function seededUnit(input: string): number {
	const hex = crypto
		.createHash("sha256")
		.update(input)
		.digest("hex")
		.slice(0, 12);
	return Number.parseInt(hex, 16) / 0xffffffffffff;
}

function stableObject<T extends JsonObject>(value: T): T {
	// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- SAFETY: sorting and rebuilding preserves the object's own JSON entries.
	return Object.fromEntries(
		Object.entries(value).sort(([left], [right]) =>
			compareCanonicalStrings(left, right),
		),
	) as T;
}

function clone<T>(value: T): T {
	if (structuredClone instanceof Function) {
		return structuredClone(value);
	}
	// SAFETY: assertion to `JSON.parse(JSON.stringify(value)) as T` is required at this boundary.
	return JSON.parse(JSON.stringify(value)) as T;
}

function withAmbientNondeterminism<T>(
	{ now, random }: { now: number; random: number },
	callback: () => T,
): T {
	const clockDescriptor = Object.getOwnPropertyDescriptor(Date, "now");
	const randomDescriptor = Object.getOwnPropertyDescriptor(Math, "random");
	if (
		!clockDescriptor ||
		!("value" in clockDescriptor) ||
		!randomDescriptor ||
		!("value" in randomDescriptor)
	)
		throw new Error(
			"replay harness requires ordinary clock and random intrinsics",
		);
	let clockInstalled = false;
	let randomInstalled = false;
	try {
		Date.now = () => now;
		clockInstalled = true;
		Math.random = () => random;
		randomInstalled = true;
		return callback();
	} finally {
		try {
			if (randomInstalled)
				Object.defineProperty(Math, "random", randomDescriptor);
		} finally {
			if (clockInstalled) Object.defineProperty(Date, "now", clockDescriptor);
		}
	}
}

export function toSeqVectorEntries(vector: SeqVector) {
	const entries = Object.entries(vector)
		.map(([streamId, seq]) => ({ streamId, seq }))
		.sort((left, right) =>
			compareCanonicalStrings(left.streamId, right.streamId),
		);
	return Object.freeze(entries.map((entry) => Object.freeze(entry)));
}
