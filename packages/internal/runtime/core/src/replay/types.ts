import type { JsonObject, JsonValue } from "../json.js";

export type ReplayMode = "live" | "replay";

export interface EventEnvelope {
	id: string;
	streamId: string;
	seq: number;
	type: string;
	v?: number;
	data: JsonValue;
	ts?: string;
	meta?: JsonObject;
}

export type SeqVector = Record<string, number>;

// domain-view:
export interface SeqVectorEntry {
	readonly streamId: string;
	readonly seq: number;
}

// domain-view:
export interface ReplayReport {
	readonly runId: string;
	readonly seqVector: readonly SeqVectorEntry[];
	readonly readSetHash: string;
	readonly stateDigest: string;
	readonly mode: ReplayMode;
	readonly seed: string;
}

export interface ReplayDivergenceRecord {
	readonly runId: string;
	readonly liveStateDigest: string;
	readonly replayStateDigest: string;
	readonly liveOrder: readonly string[];
	readonly replayOrder: readonly string[];
	readonly firstDivergentEventKey: string;
}

export interface DeterministicContext {
	seed: string;
	mode: ReplayMode;
	eventKey: string;
	now(): string;
	random(label?: string): number;
}

export type FoldFn<S> = (
	state: S,
	event: EventEnvelope,
	context: DeterministicContext,
) => S;

export type UpcastFn = (
	event: EventEnvelope,
	context: DeterministicContext,
) => EventEnvelope;
